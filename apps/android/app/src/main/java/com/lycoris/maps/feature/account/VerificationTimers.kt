package com.lycoris.maps.feature.account

import androidx.compose.runtime.mutableStateMapOf
import com.lycoris.maps.core.network.ApiFailure

/** Only deadlines survive page changes. Never save email, password or code to disk. */
internal class VerificationTimers {
    data class Deadline(val resendAt: Long, val lockedUntil: Long)
    private val byEmail = mutableStateMapOf<String, Deadline>()

    operator fun get(email: String): Deadline? = byEmail[email.trim().lowercase()]

    fun remember(email: String, seconds: Int, locked: Boolean, now: Long) {
        for ((key, value) in byEmail.toMap()) {
            if (maxOf(value.resendAt, value.lockedUntil) <= now) byEmail.remove(key)
        }
        val old = this[email]
        val until = now + seconds.coerceIn(0, 86400) * 1000L
        byEmail[email.trim().lowercase()] = Deadline(
            maxOf(old?.resendAt ?: 0, until),
            maxOf(old?.lockedUntil ?: 0, if (locked) until else 0),
        )
    }

    fun afterFailure(email: String, failure: ApiFailure?, now: Long) {
        if (failure !is ApiFailure.Http) return
        if (failure.status != 429 && failure.serviceCode !in setOf(40023, 50321, 50322)) return
        val locked = failure.serviceCode == 42931
        val delay = failure.retryAfterSeconds?.takeIf { it >= 0 } ?: if (locked) 3600 else 60
        remember(email, delay, locked, now)
    }
}
