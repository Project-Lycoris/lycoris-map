# Email verification and password recovery

The [Shanghai stack](../shanghai/README.md) serves both websites and the mobile API. Use its current release directory for all operations. The Compose file alongside this guide belongs to the retired host.

## Configure the sender

Production Compose loads `/opt/lycoris/private/app.env` and `/opt/lycoris/private/smtp.env` as raw environment files. Keep mail settings in the latter with owner-only permissions. Write bare values without shell quotes. Keep credentials out of Git, client builds, command arguments and logs. See the [commented settings](../../.env.example).

1. Preserve the existing Gmail configuration and independent `EMAIL_VERIFICATION_SECRET` of at least 32 bytes. The backend requires `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURITY=starttls`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_ADDRESS` and `SMTP_FROM_NAME` for this setup. Use a dedicated [Google app password](https://support.google.com/accounts/answer/185833?hl=en). SMTP validates the server certificate.
2. In the intended Tencent SES region, verify a dedicated sending domain and create the sender address. An example is `noreply@mail.lycoris-map.com`. Use the exact DNS records supplied for that domain. [Tencent sender configuration](https://cloud.tencent.com/document/product/1288/47454)
3. Upload the [Chinese](ses/verification-zh.html) and [English](ses/verification-en.html) HTML templates for approval. Both use only `{{code}}` and support registration and password recovery. Record the approved template IDs for the same account and region. [Tencent template configuration](https://cloud.tencent.com/document/product/1288/55193)
4. Use a dedicated server credential with the minimum permission to call `ses:SendEmail`. Enter the six values below together when the sender, templates and quota are ready. Keep the server clock synchronized for signing.

The Shanghai deployment uses the Guangzhou service and an API-only CAM identity. Its policy allows only `ses:SendEmail` and restricts the source IP to the Shanghai host's public IPv4 address (/32). This action has no sender-level resource filter. When relocating the service, update the source condition and verify the new host can send before removing the previous address. A successful request through Gmail alone does not validate this policy.

| Variable | Value |
| --- | --- |
| `TENCENT_SES_REGION` | `ap-guangzhou` or `ap-hongkong`, matching the [SES region](https://cloud.tencent.com/document/api/1288/51056) |
| `TENCENT_SES_FROM_ADDRESS` | Verified plain mailbox address, without a display name |
| `TENCENT_SES_SECRET_ID` | Tencent Cloud API SecretId starting with `AKID` |
| `TENCENT_SES_SECRET_KEY` | Corresponding SecretKey |
| `TENCENT_SES_TEMPLATE_ID_ZH` | Positive numeric ID of the Chinese template |
| `TENCENT_SES_TEMPLATE_ID_EN` | Positive numeric ID of the English template |

Omitting all six variables keeps SMTP as the sole sender. Even an empty SES variable enables validation of the group. Incomplete or invalid SES settings, or enabling SES without SMTP, prevent startup. With neither sender configured the service can start but code requests return HTTP 503. A code remains mandatory for registration.

## Delivery and failover

The backend calls [SendEmail](https://cloud.tencent.com/document/api/1288/51034) at `https://ses.tencentcloudapi.com/` with API version `2020-10-02` and a [TC3 signature](https://cloud.tencent.com/document/api/583/33846). Each request names one recipient, sets `TriggerType` to 1 and selects a subject by purpose. The [template data](https://cloud.tencent.com/document/api/1288/51053) is a JSON string with a single `code` field, preserving leading zeros.

- **Before submission**, DNS, TCP, TLS or HTTP handshake failure or timeout permits a single SMTP attempt using the same code. The connection budget is 2 seconds within the 5-second SES deadline.
- **Explicit refusal** permits SMTP only for the [allowlisted](../../src/email_verification/tencent_ses.rs) authentication, sender/template, region, quota and balance errors. Address blocks, unsubscribes, recipient rejections and frequency limits never trigger a switch.
- **Uncertain delivery** includes a lost reply, a timeout after submission, HTTP 5xx or an unrecognized response. Do not resend automatically. A provider timeout leaves the new code inactive even if the message arrives. Use a previous valid code or request a fresh one after the cooldown.
- **Acceptance** requires a valid success reply. The backend then activates the code in Redis. Provider acceptance cannot establish inbox delivery.

Each process has four delivery slots and waits up to 3 seconds for one. The combined delivery deadline is 15 seconds. The SMTP transport uses a 10-second connection timeout. The fallback gets only the remaining delivery budget.

## API and client behavior

| Endpoint | Behavior |
| --- | --- |
| `POST /api/auth/email-code` | Supply `email` and `purpose` (`register` or `reset_password`). An `X-App-Language` starting with `zh` selects Chinese, otherwise English. HTTP 200 includes `data.retryAfterSeconds` (60) and `data.expiresInSeconds` (600). The response hides account existence. |
| `POST /api/register` | Supply `email`, `password` and a six-digit `verificationCode` as a string. A missing or blank `username` gets a random public name. A blank `nickname` defaults to that username. The API temporarily accepts passwords of at least 4 UTF-16 code units for older clients. The current web form and mobile clients from 1.3.2 require at least 8. The 72 UTF-8 byte maximum applies to all clients. Successful registration verifies the email and signs the user in. Existing login credentials remain valid. |
| `POST /api/auth/reset-password` | Supply `email`, `verificationCode` and `newPassword`. Only a unique active account can reset. Reset retains the existing 4 UTF-16 unit minimum and 72-byte ceiling. Success revokes prior sessions and returns the user to login. |

Use the JSON `code` to choose the next step. For rate limits and delivery errors, `Retry-After` and `data.retryAfterSeconds` give matching seconds. Respect the delay across registration and recovery for that mailbox. A missing configuration or Redis failure defaults to a 60-second delay.

| Code | Client action |
| --- | --- |
| 4002 | Email unavailable after verification. Offer sign-in or recovery. |
| 4005 / 4007 | Remove `@` from the username or correct the registration password. The code remains unspent. |
| 4008 | Choose another username and submit the same email and still-valid code. The original expiry and failed-attempt count remain unchanged. |
| 40021 / 40022 | Check the expired, invalid or consumed code, or correct the email address. |
| 40023 | The provider rejected this recipient. Ask the user to try another address. Apply the retry delay to the original mailbox. |
| 42931 | Wait for the mailbox lock to expire. |
| 429 / 42932 | Respect the registration, recovery or sending limit. 42932 also covers provider rate and policy limits. |
| 50321 | Show the service error and remaining delay. An earlier valid code can still work after a failed resend. Avoid automatic retries. |
| 50322 | Delivery or activation could not be confirmed. Keep any previous valid code available and offer manual resend after the delay. Do not promise that a newly arrived code will work. |
| 50323 | The account was committed but session creation failed. Switch to sign-in. Never replay registration. Other HTTP 503 responses do not confirm account creation. |

## Challenge lifetime and quotas

Codes come from the OS random source. Redis stores keyed digests bound to normalized email and purpose. Recovery also binds to the account and session version. A password change invalidates an older recovery challenge. Registration checks the code before hashing and rechecks it under the database lock before disclosing username conflicts. It atomically consumes the code before returning an email conflict or inserting the account. Correct preflight checks alone never create sessions.

- The active code expires 10 minutes after activation. A pending attempt has a separate 45-second lifetime. Only a matching acceptance replaces the old code. Failed resends preserve its previous deadline. Consuming it invalidates a concurrent resend for that purpose.
- Five incorrect submissions against active challenges lock both purposes for an hour. Resending preserves the failure count. Successful consumption clears it. During a resend, entering a pending or unconfirmed code is invalid and leaves this count unchanged. Redis retains the unconfirmed digest solely for this check within the original active challenge's lifetime. No second code is activated.
- Sending reserves a 60-second cooldown per mailbox, five sends per mailbox per hour, 30 attempts per source per hour and 200 deliveries globally per 24-hour window. Source attempts and cooldowns always remain. Unconfirmed delivery retains every reservation.
- Known configuration or authentication failures refund mailbox and global slots. Recipient or policy refusals refund only the global slot. Every refund applies only within its original window. For [SMTP responses](https://www.rfc-editor.org/rfc/rfc5321.html#section-4.2.3), 551 and 553 indicate address problems. A 550 can also indicate policy rejection, so the service handles it as a limit.
- Registration defaults to five submissions per source in 600 seconds. Password recovery permits 20 reset attempts per source in 900 seconds. IPv6 sources share a /64 bucket.

Keep Redis persistence, the session namespace and the verification secret stable across restarts. The quota scripts require **Redis 7.0 or later** for [PEXPIRETIME](https://redis.io/docs/latest/commands/pexpiretime/). Verify this before rollout in each environment. The Shanghai deployment runs Redis 8.10.1.

## Rollout and rollback

1. Test the new image with the intended private configuration in isolation. Keep the previous configuration and schema-compatible image available. This mail update adds no migration. The existing [email verification migration](../../migrations/0007_email_verification.sql) stays applied.
2. Deploy the API before clients rely on optional usernames or new error codes. In the active Shanghai Compose directory, select the tested image in the private deployment environment and run the following commands. Use quiet validation to avoid disclosing interpolated secrets.

```sh
docker compose --env-file /opt/lycoris/private/deploy.env config --quiet
docker compose --env-file /opt/lycoris/private/deploy.env up -d --no-deps --force-recreate app
curl -fsS http://127.0.0.1:18081/health/ready
```

3. Confirm SES acceptance in the logs and inbox delivery using an authorized test mailbox. Check both languages and purposes, including successful registration and password recovery on a disposable account. A successful HTTP response may have used SMTP. Readiness checks PostgreSQL and Redis only.
4. For a provider rollback, remove all six SES entries, keep the SMTP and verification settings, and recreate only `app` as above. This preserves the new registration contract. If an image rollback is necessary, drain in-flight sends, restore the saved compatible image and configuration, and check client compatibility. Older images can require an explicit username. Keep all user writes, schema history, counters and lockouts.

## Operational checks

From the repository root on the deployment host, run the following in Bash. The [checker](../shanghai/check-mail-health.py) reads the existing text logs in chronological order. It uses no credentials, network or mail API and outputs only fixed labels and counts. Keep HTTP request logs and the mail module at INFO or more verbose.

```bash
set -o pipefail
docker logs --since 10m lycoris-shanghai-app-1 2>&1 |
  python3 backend/deploy/shanghai/check-mail-health.py
```

A scheduler can run this every five minutes and forward the JSON summary and nonzero status to the existing alert channel. Deduplicate overlapping windows. The script does not install a timer or send alerts.

| Exit | Meaning and response |
| --- | --- |
| 0 | Below threshold, or idle when the service logged other requests only. A quiet window provides no delivery evidence. |
| 1 | At least three SES fallbacks, rejections or uncertain outcomes combined, or at least three SMTP failures. Check provider quota, authentication, template approval and connectivity. Respect recipient policy decisions. |
| 2 | At least two HTTP 503 responses on the code-sending POST without an intervening success. This takes priority over provider warnings. A 429 cannot demonstrate recovery. Check both providers and Redis. |
| 3 | Empty or unrecognized input. Check container name, log format and log level. Check the pipeline status for Docker failures. |

For incident correlation use the response `X-Request-ID` locally. On registration, verification and recovery POSTs, `request completed` includes a fixed `outcome` and the numeric `api_code` when an API envelope was returned. For example, 4007 means password validation failed, 4008 means the username conflicts and 4002 means the email is unavailable. A plain HTTP 400 has no such meaning. Verify the ID and route before attributing a failure. Never include raw logs, addresses, verification codes, credentials or provider response bodies in alerts.

## Offline tests

Run from `backend/` with the [synthetic loopback databases](../../README.md#local-development). Tests use simulated message delivery and an in-memory HTTP peer.

```sh
SQLX_OFFLINE=true cargo test --locked --lib email_verification
SQLX_OFFLINE=true cargo test --locked --test email_verification
SQLX_OFFLINE=true cargo test --locked --test auth_integration registration
python3 deploy/shanghai/check-mail-health.py --self-test
```
