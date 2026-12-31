//! Tencent Cloud SES SendEmail (2020-10-02), signed with TC3-HMAC-SHA256.
//! SendEmail has no idempotency key. A lost acknowledgement cannot trigger SMTP.
//! https://cloud.tencent.com/document/api/1288/51034
//! https://cloud.tencent.com/document/api/583/33846

use super::{CodeError, CodeMailer, ConfigError, Purpose, RESEND_SECONDS, SendResult};
use bytes::Bytes;
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Request, StatusCode, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{ffi::OsString, fmt::Write, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, crypto::ring, pki_types::ServerName},
};

const HOST: &str = "ses.tencentcloudapi.com";
const CONTENT_TYPE: &str = "application/json; charset=utf-8";
const SIGNED_HEADERS: &str = "content-type;host;x-tc-action";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const SES_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESPONSE_BYTES: usize = 32 * 1024;
const ENV: [&str; 6] = [
    "TENCENT_SES_SECRET_ID",
    "TENCENT_SES_SECRET_KEY",
    "TENCENT_SES_REGION",
    "TENCENT_SES_FROM_ADDRESS",
    "TENCENT_SES_TEMPLATE_ID_ZH",
    "TENCENT_SES_TEMPLATE_ID_EN",
];

// Deliberately no Debug or Serialize. Report configuration errors by name only.
#[derive(Clone)]
pub struct SesConfig {
    secret_id: String,
    secret_key: String,
    region: String,
    from: String,
    template_zh: u64,
    template_en: u64,
}

impl SesConfig {
    pub fn from_env() -> Result<Option<Self>, ConfigError> {
        Self::parse(ENV.map(std::env::var_os))
    }

    fn parse(values: [Option<OsString>; 6]) -> Result<Option<Self>, ConfigError> {
        if values.iter().all(Option::is_none) {
            return Ok(None);
        }
        let required = |i: usize| {
            values[i]
                .as_ref()
                .ok_or(ConfigError::Missing(ENV[i]))?
                .to_str()
                .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
                .ok_or(ConfigError::Invalid(ENV[i]))
        };
        let secret_id = required(0)?;
        if !secret_id.starts_with("AKID")
            || !(16..=128).contains(&secret_id.len())
            || !secret_id.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return Err(ConfigError::Invalid(ENV[0]));
        }
        let secret_key = required(1)?;
        if !(16..=256).contains(&secret_key.len()) {
            return Err(ConfigError::Invalid(ENV[1]));
        }
        let region = required(2)?;
        if !matches!(region, "ap-guangzhou" | "ap-hongkong") {
            return Err(ConfigError::Invalid(ENV[2]));
        }
        let from = required(3)?;
        if from.len() > 254 || from.parse::<lettre::Address>().is_err() {
            return Err(ConfigError::Invalid(ENV[3]));
        }
        let template = |i| {
            let raw = required(i)?;
            raw.parse::<u64>()
                .ok()
                .filter(|n| *n != 0 && raw.bytes().all(|b| b.is_ascii_digit()))
                .ok_or(ConfigError::Invalid(ENV[i]))
        };
        Ok(Some(Self {
            secret_id: secret_id.to_owned(),
            secret_key: secret_key.to_owned(),
            region: region.to_owned(),
            from: from.to_owned(),
            template_zh: template(4)?,
            template_en: template(5)?,
        }))
    }

    fn request(
        &self,
        email: &str,
        purpose: Purpose,
        code: &str,
        chinese: bool,
        now: DateTime<Utc>,
    ) -> Result<Request<Full<Bytes>>, axum::http::Error> {
        let subject = match (purpose, chinese) {
            (Purpose::Register, true) => "夏水仙注册验证码",
            (Purpose::ResetPassword, true) => "夏水仙重置密码验证码",
            (Purpose::Register, false) => "Lycoris Maps registration code",
            (Purpose::ResetPassword, false) => "Lycoris Maps password reset code",
        };
        let payload = json!({
            "FromEmailAddress": self.from,
            "Destination": [email],
            "Subject": subject,
            "TriggerType": 1,
            "Template": {
                "TemplateID": if chinese { self.template_zh } else { self.template_en },
                "TemplateData": json!({"code": code}).to_string()
            }
        })
        .to_string();
        // Sign exactly the UTF-8 bytes written to the wire.
        let authorization = self.authorization(now, payload.as_bytes());
        let mut request = Request::post("/")
            .header(header::HOST, HOST)
            .header(header::CONTENT_TYPE, CONTENT_TYPE)
            .header("X-TC-Action", "SendEmail")
            .header("X-TC-Timestamp", now.timestamp())
            .header("X-TC-Version", "2020-10-02")
            .header("X-TC-Region", &self.region)
            .header(header::AUTHORIZATION, authorization)
            .body(Full::new(Bytes::from(payload)))?;
        if let Some(auth) = request.headers_mut().get_mut(header::AUTHORIZATION) {
            auth.set_sensitive(true);
        }
        Ok(request)
    }

    fn authorization(&self, now: DateTime<Utc>, payload: &[u8]) -> String {
        fn hex(bytes: &[u8]) -> String {
            let mut s = String::with_capacity(bytes.len() * 2);
            for b in bytes {
                write!(s, "{b:02x}").expect("formatting to String");
            }
            s
        }
        fn sign(key: &[u8], text: &str) -> [u8; 32] {
            let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC supports all key sizes");
            mac.update(text.as_bytes());
            mac.finalize().into_bytes().into()
        }
        let digest = hex(&Sha256::digest(payload));
        let canonical = format!(
            "POST\n/\n\ncontent-type:{CONTENT_TYPE}\nhost:{HOST}\nx-tc-action:sendemail\n\n{SIGNED_HEADERS}\n{digest}"
        );
        let date = now.format("%Y-%m-%d").to_string();
        let scope = format!("{date}/ses/tc3_request");
        let to_sign = format!(
            "TC3-HMAC-SHA256\n{}\n{scope}\n{}",
            now.timestamp(),
            hex(&Sha256::digest(canonical.as_bytes()))
        );
        let day = sign(format!("TC3{}", self.secret_key).as_bytes(), &date);
        let service = sign(&day, "ses");
        let signing_key = sign(&service, "tc3_request");
        let signature = hex(&sign(&signing_key, &to_sign));
        format!(
            "TC3-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={SIGNED_HEADERS}, Signature={signature}",
            self.secret_id
        )
    }
}

pub(super) struct TencentMailer {
    ses: SesConfig,
    backup: Arc<dyn CodeMailer>,
    tls: TlsConnector,
}

impl TencentMailer {
    pub(super) fn new(ses: SesConfig, backup: Arc<dyn CodeMailer>) -> Self {
        let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let tls = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("ring supports TLS 1.2 and 1.3")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Self {
            ses,
            backup,
            tls: TlsConnector::from(Arc::new(tls)),
        }
    }

    async fn connect(&self) -> Result<tokio_rustls::client::TlsStream<TcpStream>, &'static str> {
        let socket = TcpStream::connect((HOST, 443))
            .await
            .map_err(|_| "dns_tcp")?;
        let name = ServerName::try_from(HOST).map_err(|_| "host")?;
        self.tls.connect(name, socket).await.map_err(|_| "tls")
    }

    async fn deliver<T: AsyncRead + AsyncWrite + Unpin>(
        &self,
        email: &str,
        purpose: Purpose,
        code: &str,
        chinese: bool,
        open: impl Future<Output = Result<T, &'static str>>,
    ) -> Result<(), CodeError> {
        let request = self
            .ses
            .request(email, purpose, code, chinese, Utc::now())
            .map_err(|_| CodeError::Unavailable)?;
        let result = timeout(SES_TIMEOUT, submit(request, open))
            .await
            .unwrap_or(Delivery::Unknown("timeout"));
        match result {
            Delivery::Accepted => {
                tracing::info!(provider = "tencent_ses", "verification accepted");
                Ok(())
            }
            Delivery::Fallback(stage) => {
                tracing::warn!(
                    provider = "tencent_ses",
                    stage,
                    "verification switching to SMTP"
                );
                self.backup.send(email, purpose, code, chinese).await
            }
            Delivery::Rejected(stage) => {
                tracing::warn!(provider = "tencent_ses", stage, "verification rejected");
                Err(match stage {
                    "recipient" => CodeError::RecipientRejected(RESEND_SECONDS),
                    _ => CodeError::Limited(RESEND_SECONDS),
                })
            }
            Delivery::Unknown(stage) => {
                tracing::error!(
                    provider = "tencent_ses",
                    stage,
                    "verification delivery unconfirmed"
                );
                Err(CodeError::TimedOut)
            }
        }
    }
}

impl CodeMailer for TencentMailer {
    fn send<'a>(
        &'a self,
        email: &'a str,
        purpose: Purpose,
        code: &'a str,
        chinese: bool,
    ) -> SendResult<'a> {
        Box::pin(self.deliver(email, purpose, code, chinese, self.connect()))
    }
}

// Stages are fixed labels. SES errors and HTTP bodies may contain personal data.
#[derive(Debug, PartialEq, Eq)]
enum Delivery {
    Accepted,
    Fallback(&'static str),
    Rejected(&'static str),
    Unknown(&'static str),
}

async fn submit<T: AsyncRead + AsyncWrite + Unpin>(
    request: Request<Full<Bytes>>,
    open: impl Future<Output = Result<T, &'static str>>,
) -> Delivery {
    let handshake = async {
        let stream = open.await?;
        http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|_| "http_handshake")
    };
    let (mut sender, connection) = match timeout(CONNECT_TIMEOUT, handshake).await {
        Err(_) => return Delivery::Fallback("connect_timeout"),
        Ok(Err(stage)) => return Delivery::Fallback(stage),
        Ok(Ok(pair)) => pair,
    };
    // From send_request onwards any transport failure is ambiguous. Drive the
    // single connection in this future so cancellation drops the socket too.
    let exchange = async {
        let Ok(response) = sender.send_request(request).await else {
            return Delivery::Unknown("request");
        };
        let status = response.status();
        let body = Limited::new(response.into_body(), MAX_RESPONSE_BYTES);
        match body.collect().await {
            Ok(data) => classify(status, &data.to_bytes()),
            Err(_) => Delivery::Unknown("body"),
        }
    };
    tokio::pin!(exchange);
    tokio::select! {
        result = &mut exchange => result,
        _ = connection => exchange.await,
    }
}

#[derive(Deserialize)]
struct Envelope {
    #[serde(rename = "Response")]
    response: SesResponse,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SesResponse {
    request_id: String,
    message_id: Option<String>,
    error: Option<SesError>,
}
#[derive(Deserialize)]
struct SesError {
    #[serde(rename = "Code")]
    code: String,
}

fn classify(status: StatusCode, body: &[u8]) -> Delivery {
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Delivery::Rejected("rate_limit");
    }
    if status != StatusCode::OK
        && (!status.is_client_error() || status == StatusCode::REQUEST_TIMEOUT)
    {
        return Delivery::Unknown("http_status");
    }
    let Ok(Envelope { response }) = serde_json::from_slice(body) else {
        return Delivery::Unknown("malformed");
    };
    if response.request_id.trim().is_empty() {
        return Delivery::Unknown("missing_id");
    }
    let code = match (response.message_id, response.error) {
        (Some(id), None) if status == StatusCode::OK && !id.trim().is_empty() => {
            return Delivery::Accepted;
        }
        (None, Some(error)) => error.code,
        _ => return Delivery::Unknown("inconsistent"),
    };
    // Only exact errors establishing non-submission and unrelated to recipient
    // policy may switch channels. Never copy a provider-supplied code into logs.
    match code.as_str() {
        "FailedOperation.ExceedSendLimit"
        | "FailedOperation.InsufficientBalance"
        | "FailedOperation.InsufficientQuota" => Delivery::Fallback("quota"),
        "FailedOperation.IncorrectSender"
        | "FailedOperation.InvalidTemplateID"
        | "FailedOperation.NotAuthenticatedSender"
        | "FailedOperation.WrongContentJson"
        | "InvalidParameterValue.InvalidEmailIdentity"
        | "UnsupportedRegion" => Delivery::Fallback("configuration"),
        "AuthFailure.InvalidAuthorization"
        | "AuthFailure.InvalidSecretId"
        | "AuthFailure.SecretIdNotFound"
        | "AuthFailure.SignatureExpire"
        | "AuthFailure.SignatureFailure"
        | "AuthFailure.UnauthorizedOperation"
        | "UnauthorizedOperation" => Delivery::Fallback("auth"),
        "FailedOperation.EmailAddrInBlacklist"
        | "FailedOperation.ReceiverHasUnsubscribed"
        | "FailedOperation.RejectedByRecipients"
        | "FailedOperation.IncorrectEmail"
        | "FailedOperation.UnsupportMailType"
        | "InvalidParameterValue.ReceiverEmailInvalid" => Delivery::Rejected("recipient"),
        "FailedOperation.FrequencyLimit"
        | "FailedOperation.HighRejectionRate"
        | "FailedOperation.TemporaryBlocked"
        | "RequestLimitExceeded"
        | "RequestLimitExceeded.GlobalRegionUinLimitExceeded"
        | "RequestLimitExceeded.IPLimitExceeded"
        | "RequestLimitExceeded.UinLimitExceeded" => Delivery::Rejected("policy"),
        _ => Delivery::Unknown("unclassified"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::{pending, ready};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex};

    fn values() -> [Option<OsString>; 6] {
        [
            "AKIDsynthetic00000000000000001",
            "syntheticSecretKeyForSesTestsOnly",
            "ap-guangzhou",
            "noreply@example.test",
            "431",
            "982",
        ]
        .map(|v| Some(OsString::from(v)))
    }

    fn config() -> SesConfig {
        SesConfig::parse(values()).unwrap().unwrap()
    }

    #[test]
    fn settings_are_optional_as_a_group_and_never_exposed_in_errors() {
        assert!(SesConfig::parse(ENV.map(|_| None)).unwrap().is_none());
        for (i, field) in ENV.iter().enumerate() {
            let mut missing = values();
            missing[i] = None;
            assert!(
                matches!(SesConfig::parse(missing), Err(ConfigError::Missing(k)) if k == *field)
            );
        }
        for (i, invalid) in [
            (0, "AKIDbad/credential"),
            (1, "unsafe\r\nx-secret: injected"),
            (1, ""),
            (2, "ap-shanghai"),
            (3, "not-an-email"),
            (4, "0"),
            (5, "-2"),
            (5, "1234 "),
        ] {
            let mut fields = values();
            fields[i] = Some(OsString::from(invalid));
            assert!(
                matches!(SesConfig::parse(fields), Err(ConfigError::Invalid(k)) if k == ENV[i])
            );
        }
        let mut hk = values();
        hk[2] = Some("ap-hongkong".into());
        assert!(SesConfig::parse(hk).unwrap().is_some());
    }

    #[tokio::test]
    async fn signed_request_uses_the_exact_utf8_body_and_utc_scope() {
        // Independent Python hashlib/hmac calculation with synthetic credentials.
        // At this timestamp China is already on the next calendar day.
        let now = DateTime::from_timestamp(1_551_113_065, 0).unwrap();
        let request = config()
            .request("test@example.test", Purpose::Register, "001060", true, now)
            .unwrap();
        assert_eq!(request.method(), "POST");
        assert_eq!(request.uri(), "/");
        let headers = request.headers();
        assert_eq!(headers["host"], "ses.tencentcloudapi.com");
        assert_eq!(headers["content-type"], "application/json; charset=utf-8");
        assert_eq!(headers["x-tc-action"], "SendEmail");
        assert_eq!(headers["x-tc-version"], "2020-10-02");
        assert_eq!(headers["x-tc-region"], "ap-guangzhou");
        assert_eq!(headers["x-tc-timestamp"], "1551113065");
        assert!(headers["authorization"].is_sensitive());
        assert_eq!(
            headers["authorization"],
            concat!(
                "TC3-HMAC-SHA256 Credential=AKIDsynthetic00000000000000001/2019-02-25/ses/tc3_request, ",
                "SignedHeaders=content-type;host;x-tc-action, ",
                "Signature=1985474f0f3466e5ec6ed114cebb916e0a804b5e5a647983853f3a33e303821b"
            )
        );
        let bytes = request.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            body,
            json!({
                "Destination": ["test@example.test"],
                "FromEmailAddress": "noreply@example.test",
                "Subject": "夏水仙注册验证码", "TriggerType":1,
                "Template":{"TemplateID":431, "TemplateData":r#"{"code":"001060"}"#}
            })
        );
        let reset = config()
            .request(
                "test@example.test",
                Purpose::ResetPassword,
                "001060",
                false,
                now,
            )
            .unwrap();
        let bytes = reset.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["Template"]["TemplateID"], 982);
        assert_eq!(body["Subject"], "Lycoris Maps password reset code");
    }

    fn failure(code: &str) -> String {
        json!({"Response":{"RequestId":"example","Error":{"Code":code,"Message":"secret"}}})
            .to_string()
    }

    #[test]
    fn recipient_rejections_and_rate_limits_never_switch_providers() {
        for code in [
            "FailedOperation.EmailAddrInBlacklist",
            "FailedOperation.ReceiverHasUnsubscribed",
            "FailedOperation.RejectedByRecipients",
            "FailedOperation.FrequencyLimit",
            "FailedOperation.HighRejectionRate",
            "FailedOperation.TemporaryBlocked",
            "InvalidParameterValue.ReceiverEmailInvalid",
            "RequestLimitExceeded",
        ] {
            assert!(matches!(
                classify(StatusCode::OK, failure(code).as_bytes()),
                Delivery::Rejected(_)
            ));
        }
        assert_eq!(
            classify(StatusCode::TOO_MANY_REQUESTS, b""),
            Delivery::Rejected("rate_limit")
        );
    }

    #[test]
    fn only_unambiguous_provider_errors_can_use_backup() {
        for (code, stage) in [
            ("FailedOperation.ExceedSendLimit", "quota"),
            ("FailedOperation.InsufficientBalance", "quota"),
            ("FailedOperation.InsufficientQuota", "quota"),
            ("FailedOperation.InvalidTemplateID", "configuration"),
            ("FailedOperation.NotAuthenticatedSender", "configuration"),
            ("AuthFailure.SignatureFailure", "auth"),
        ] {
            let json = failure(code);
            assert_eq!(
                classify(StatusCode::OK, json.as_bytes()),
                Delivery::Fallback(stage)
            );
            for status in [
                StatusCode::GATEWAY_TIMEOUT,
                StatusCode::REQUEST_TIMEOUT,
                StatusCode::FOUND,
            ] {
                assert!(matches!(
                    classify(status, json.as_bytes()),
                    Delivery::Unknown(_)
                ));
            }
        }
        for body in [
            b"not json".as_slice(),
            br#"{"Response":{"RequestId":"id"}}"#,
            br#"{"Response":{"MessageId":"accepted","RequestId":"id","Error":{"Code":"AuthFailure.SignatureFailure"}}}"#,
            br#"{"Response":{"Error":{"Code":"FailedOperation.InvalidTemplateID"}}}"#,
            failure("InternalError").as_bytes(),
            failure("AuthFailure.Other").as_bytes(),
        ] {
            assert!(matches!(classify(StatusCode::OK, body), Delivery::Unknown(_)));
        }
    }

    #[derive(Default)]
    struct Backup(AtomicUsize);
    impl CodeMailer for Backup {
        fn send<'a>(
            &'a self,
            email: &'a str,
            purpose: Purpose,
            code: &'a str,
            chinese: bool,
        ) -> SendResult<'a> {
            assert_eq!(email, "test@example.test");
            assert!(purpose == Purpose::ResetPassword && !chinese);
            assert_eq!(code, "012345");
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(ready(Ok(())))
        }
    }

    async fn simulate(mailer: &TencentMailer, reply: Option<&str>) -> Result<(), CodeError> {
        let (client, mut server) = duplex(65536);
        let (result, ()) = tokio::join!(
            mailer.deliver(
                "test@example.test",
                Purpose::ResetPassword,
                "012345",
                false,
                ready(Ok(client))
            ),
            async move {
                let mut buffer = [0; 4096];
                let n = server.read(&mut buffer).await.unwrap();
                assert!(buffer[..n].starts_with(b"POST / HTTP/1.1"));
                if let Some(body) = reply {
                    let data = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    server.write_all(data.as_bytes()).await.unwrap();
                }
                // None simulates the peer disconnecting after reading the POST.
            }
        );
        result
    }

    #[tokio::test]
    async fn single_attempt_and_smtp_fallback_preserve_the_code() {
        let backup = Arc::new(Backup::default());
        let mailer = TencentMailer::new(config(), backup.clone());
        let accepted = r#"{"Response":{"MessageId":"queued","RequestId":"id"}}"#;
        assert_eq!(simulate(&mailer, Some(accepted)).await, Ok(()));
        let denied = failure("FailedOperation.ReceiverHasUnsubscribed");
        assert_eq!(
            simulate(&mailer, Some(&denied)).await,
            Err(CodeError::RecipientRejected(RESEND_SECONDS))
        );
        let policy = failure("FailedOperation.FrequencyLimit");
        assert_eq!(
            simulate(&mailer, Some(&policy)).await,
            Err(CodeError::Limited(RESEND_SECONDS))
        );
        assert_eq!(simulate(&mailer, None).await, Err(CodeError::TimedOut));
        assert_eq!(
            simulate(&mailer, Some(&"a".repeat(MAX_RESPONSE_BYTES + 1))).await,
            Err(CodeError::TimedOut)
        );
        assert_eq!(backup.0.load(Ordering::SeqCst), 0);

        let quota = failure("FailedOperation.InsufficientQuota");
        assert_eq!(simulate(&mailer, Some(&quota)).await, Ok(()));
        assert_eq!(backup.0.load(Ordering::SeqCst), 1);
        let failed_tls = ready(Err::<DuplexStream, _>("tls"));
        assert_eq!(
            mailer
                .deliver(
                    "test@example.test",
                    Purpose::ResetPassword,
                    "012345",
                    false,
                    failed_tls
                )
                .await,
            Ok(())
        );
        assert_eq!(backup.0.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn only_the_timeout_before_submission_allows_smtp() {
        let backup = Arc::new(Backup::default());
        let mailer = TencentMailer::new(config(), backup.clone());
        let never_connects = pending::<Result<DuplexStream, &'static str>>();
        let (connected, _silent_peer) = duplex(4096);
        let (before, after) = tokio::join!(
            mailer.deliver(
                "test@example.test",
                Purpose::ResetPassword,
                "012345",
                false,
                never_connects
            ),
            mailer.deliver(
                "test@example.test",
                Purpose::ResetPassword,
                "012345",
                false,
                ready(Ok(connected))
            ),
        );
        assert_eq!(before, Ok(()));
        assert_eq!(after, Err(CodeError::TimedOut));
        assert_eq!(backup.0.load(Ordering::SeqCst), 1);
    }
}
