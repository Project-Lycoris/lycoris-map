package com.lycoris.maps.core.data

import android.content.Context

data class PendingDeletionMarker(val origin: String, val owner: String, val createdAtMs: Long)

interface PendingDeletionStore {
    fun mark(origin: String, owner: String)
    fun read(): PendingDeletionMarker?
    fun clear(origin: String, owner: String)
}

class InMemoryPendingDeletionStore(
    private val now: () -> Long = System::currentTimeMillis,
) : PendingDeletionStore {
    private var marker: PendingDeletionMarker? = null

    @Synchronized
    override fun mark(origin: String, owner: String) {
        if (origin.isBlank() || owner.isBlank()) return
        marker = PendingDeletionMarker(origin, owner, now())
    }

    @Synchronized
    override fun read(): PendingDeletionMarker? {
        val current = marker ?: return null
        if (now() - current.createdAtMs > TTL_MS) {
            marker = null
            return null
        }
        return current
    }

    @Synchronized
    override fun clear(origin: String, owner: String) {
        val current = marker ?: return
        if (current.origin == origin && current.owner == owner) marker = null
    }

    companion object {
        private const val TTL_MS = 24L * 60L * 60L * 1000L
    }
}

class PrefsPendingDeletionStore(
    context: Context,
    private val now: () -> Long = System::currentTimeMillis,
) : PendingDeletionStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @Synchronized
    override fun mark(origin: String, owner: String) {
        if (origin.isBlank() || owner.isBlank()) return
        prefs.edit()
            .putString(KEY_ORIGIN, origin)
            .putString(KEY_OWNER, owner)
            .putLong(KEY_CREATED_AT, now())
            .commit()
    }

    @Synchronized
    override fun read(): PendingDeletionMarker? {
        val origin = prefs.getString(KEY_ORIGIN, null)?.takeIf { it.isNotBlank() } ?: return null
        val owner = prefs.getString(KEY_OWNER, null)?.takeIf { it.isNotBlank() } ?: return null
        val createdAt = prefs.getLong(KEY_CREATED_AT, 0L)
        if (createdAt <= 0L || now() - createdAt > TTL_MS) {
            prefs.edit().clear().apply()
            return null
        }
        return PendingDeletionMarker(origin, owner, createdAt)
    }

    @Synchronized
    override fun clear(origin: String, owner: String) {
        val current = read() ?: return
        if (current.origin == origin && current.owner == owner) {
            prefs.edit().clear().commit()
        }
    }

    companion object {
        private const val PREFS_NAME = "lycoris_pending_account_deletion"
        private const val KEY_ORIGIN = "origin"
        private const val KEY_OWNER = "owner"
        private const val KEY_CREATED_AT = "created_at"
        private const val TTL_MS = 24L * 60L * 60L * 1000L
    }
}
