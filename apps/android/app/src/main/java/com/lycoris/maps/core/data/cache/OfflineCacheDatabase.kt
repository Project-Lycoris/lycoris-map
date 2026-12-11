package com.lycoris.maps.core.data.cache

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Transaction
import com.lycoris.maps.core.model.GeoBounds
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.network.LycorisJson
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString

/**
 * Disposable read cache for offline browsing (public viewport markers + account-scoped favorites).
 * Stored in [Context.getCacheDir] — strictly separate from `ContributionDatabase` in `noBackupFilesDir`.
 */
interface OfflineReadCache {
    suspend fun savePublicMarkers(origin: String, language: Language, markers: List<Marker>)
    suspend fun loadPublicMarkers(origin: String, language: Language, bounds: GeoBounds): List<Marker>
    suspend fun loadPublicMarker(origin: String, language: Language, id: Long): Marker?
    suspend fun removePublicMarker(origin: String, id: Long)
    suspend fun clearPublic(origin: String) {}

    fun privateGeneration(): Long
    /**
     * Synchronously invalidates prior-process rows and all current-process rows <= returned value,
     * so concurrent in-flight writes from an older session cannot land after logout/account switch.
     */
    fun beginPrivateInvalidation(): Long
    suspend fun saveFavorites(origin: String, ownerPublicId: String, language: Language, markers: List<Marker>, generation: Long)
    suspend fun loadFavorites(origin: String, ownerPublicId: String, language: Language): List<Marker>
    suspend fun removeFavorite(origin: String, ownerPublicId: String, id: Long)
    suspend fun pruneOtherOwners(origin: String, activeOwnerPublicId: String)
    suspend fun clearPrivateUpTo(upToGeneration: Long)
    suspend fun clearAllPrivate()
}

@Entity(
    tableName = "cached_public_places",
    primaryKeys = ["origin", "language", "markerId"],
    indices = [
        Index(value = ["origin", "language", "lat", "lng"]),
        Index(value = ["origin", "language", "savedAt"]),
    ],
)
data class CachedPublicPlaceEntity(
    val origin: String,
    val language: String,
    val markerId: Long,
    val lat: Double,
    val lng: Double,
    val payload: String,
    val savedAt: Long,
)

@Entity(
    tableName = "cached_favorite_places",
    primaryKeys = ["origin", "ownerPublicId", "language", "markerId"],
    indices = [
        Index(value = ["origin", "ownerPublicId", "language"]),
        Index(value = ["cacheInstance", "cacheGeneration"]),
    ],
)
data class CachedFavoritePlaceEntity(
    val origin: String,
    val ownerPublicId: String,
    val language: String,
    val markerId: Long,
    val sortOrder: Int,
    val cacheInstance: String,
    val cacheGeneration: Long,
    val payload: String,
    val savedAt: Long,
)

@Dao
interface OfflineCacheDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPublic(items: List<CachedPublicPlaceEntity>)

    @Query(
        "SELECT * FROM cached_public_places WHERE origin = :origin AND language = :language " +
            "AND lat >= :south AND lat <= :north AND lng >= :west AND lng <= :east ORDER BY savedAt DESC LIMIT 500",
    )
    suspend fun queryPublicInBounds(
        origin: String,
        language: String,
        south: Double,
        north: Double,
        west: Double,
        east: Double,
    ): List<CachedPublicPlaceEntity>

    @Query("SELECT * FROM cached_public_places WHERE origin = :origin AND language = :language AND markerId = :id LIMIT 1")
    suspend fun getPublic(origin: String, language: String, id: Long): CachedPublicPlaceEntity?

    @Query("DELETE FROM cached_public_places WHERE origin = :origin AND markerId = :id")
    suspend fun deletePublic(origin: String, id: Long)

    @Query("DELETE FROM cached_public_places WHERE origin = :origin")
    suspend fun clearPublic(origin: String)

    @Query(
        "DELETE FROM cached_public_places WHERE origin = :origin AND language = :language " +
            "AND markerId NOT IN (SELECT markerId FROM cached_public_places WHERE origin = :origin AND language = :language ORDER BY savedAt DESC LIMIT :limit)",
    )
    suspend fun trimPublic(origin: String, language: String, limit: Int)

    @Query("DELETE FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId = :owner AND language = :language")
    suspend fun deleteFavoritesForScope(origin: String, owner: String, language: String)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertFavorites(items: List<CachedFavoritePlaceEntity>)

    @Transaction
    suspend fun replaceFavorites(origin: String, owner: String, language: String, items: List<CachedFavoritePlaceEntity>) {
        deleteFavoritesForScope(origin, owner, language)
        if (items.isNotEmpty()) upsertFavorites(items)
    }

    @Query("SELECT * FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId = :owner AND language = :language ORDER BY sortOrder ASC")
    suspend fun queryFavorites(origin: String, owner: String, language: String): List<CachedFavoritePlaceEntity>

    @Query("DELETE FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId = :owner AND markerId = :id")
    suspend fun deleteFavorite(origin: String, owner: String, id: Long)

    @Query("DELETE FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId != :activeOwner")
    suspend fun deleteOtherOwners(origin: String, activeOwner: String)

    @Query("DELETE FROM cached_favorite_places WHERE cacheInstance != :instanceId OR cacheGeneration <= :upToGeneration")
    suspend fun deleteFavoritesInvalidated(instanceId: String, upToGeneration: Long)

    @Query("DELETE FROM cached_favorite_places")
    suspend fun clearAllFavorites()
}

@Database(
    entities = [CachedPublicPlaceEntity::class, CachedFavoritePlaceEntity::class],
    version = 2,
    exportSchema = false,
)
abstract class OfflineCacheDatabase : RoomDatabase() {
    abstract fun cache(): OfflineCacheDao

    companion object {
        fun open(context: Context): OfflineCacheDatabase = Room.databaseBuilder(
            context.applicationContext,
            OfflineCacheDatabase::class.java,
            File(context.applicationContext.cacheDir, "offline-cache.db").absolutePath,
        ).fallbackToDestructiveMigration(dropAllTables = true).build()
    }
}

class RoomOfflineReadCache(
    private val dao: OfflineCacheDao,
    private val maxPublicPerScope: Int = 500,
    private val instanceId: String = UUID.randomUUID().toString(),
) : OfflineReadCache {
    private val privateGen = AtomicLong(0L)
    private val invalidatedPriorInstances = AtomicBoolean(false)
    private val invalidatedUpTo = AtomicLong(-1L)
    private val privateGate = Mutex()

    override suspend fun savePublicMarkers(origin: String, language: Language, markers: List<Marker>) {
        if (origin.isBlank()) return
        val publicOnly = markers.filter { it.hasValidLocation && it.publiclyVisible }
        if (publicOnly.isEmpty()) return
        val now = System.currentTimeMillis()
        runCacheOp {
            val entities = publicOnly.map { marker ->
                CachedPublicPlaceEntity(
                    origin = origin,
                    language = language.tag,
                    markerId = marker.id,
                    lat = marker.lat,
                    lng = marker.lng,
                    payload = LycorisJson.encodeToString(marker),
                    savedAt = now,
                )
            }
            dao.upsertPublic(entities)
            dao.trimPublic(origin, language.tag, maxPublicPerScope)
        }
    }

    override suspend fun loadPublicMarkers(origin: String, language: Language, bounds: GeoBounds): List<Marker> {
        if (origin.isBlank()) return emptyList()
        return runCacheOp(emptyList()) {
            bounds.segments().flatMap { seg ->
                dao.queryPublicInBounds(origin, language.tag, seg.south, seg.north, seg.west, seg.east)
            }.mapNotNull { decodeMarker(it.payload) }
                .filter { it.hasValidLocation && it.publiclyVisible }
                .distinctBy { it.id }
        }
    }

    override suspend fun loadPublicMarker(origin: String, language: Language, id: Long): Marker? {
        if (origin.isBlank() || id <= 0L) return null
        return runCacheOp(null) {
            dao.getPublic(origin, language.tag, id)?.let { decodeMarker(it.payload) }
                ?.takeIf { it.id == id && it.hasValidLocation && it.publiclyVisible }
        }
    }

    override suspend fun removePublicMarker(origin: String, id: Long) {
        if (origin.isBlank() || id <= 0L) return
        runCacheOp { dao.deletePublic(origin, id) }
    }

    override suspend fun clearPublic(origin: String) {
        if (origin.isBlank()) return
        runCacheOp { dao.clearPublic(origin) }
    }

    override fun privateGeneration(): Long = privateGen.get()

    override fun beginPrivateInvalidation(): Long {
        invalidatedPriorInstances.set(true)
        val upTo = privateGen.getAndIncrement()
        invalidatedUpTo.accumulateAndGet(upTo, ::maxOf)
        return upTo
    }

    override suspend fun saveFavorites(
        origin: String,
        ownerPublicId: String,
        language: Language,
        markers: List<Marker>,
        generation: Long,
    ) {
        if (origin.isBlank() || ownerPublicId.isBlank()) return
        privateGate.withLock {
            if (privateGen.get() != generation || generation <= invalidatedUpTo.get()) return
            val now = System.currentTimeMillis()
            runCacheOp {
                val items = markers.mapIndexed { index, marker ->
                    CachedFavoritePlaceEntity(
                        origin = origin,
                        ownerPublicId = ownerPublicId,
                        language = language.tag,
                        markerId = marker.id,
                        sortOrder = index,
                        cacheInstance = instanceId,
                        cacheGeneration = generation,
                        payload = LycorisJson.encodeToString(marker),
                        savedAt = now,
                    )
                }
                dao.replaceFavorites(origin, ownerPublicId, language.tag, items)
            }
        }
    }

    override suspend fun loadFavorites(origin: String, ownerPublicId: String, language: Language): List<Marker> {
        if (origin.isBlank() || ownerPublicId.isBlank()) return emptyList()
        return privateGate.withLock {
            runCacheOp(emptyList()) {
                val priorInvalidated = invalidatedPriorInstances.get()
                val cutoff = invalidatedUpTo.get()
                dao.queryFavorites(origin, ownerPublicId, language.tag)
                    .filter { row ->
                        if (row.cacheInstance == instanceId) row.cacheGeneration > cutoff
                        else !priorInvalidated
                    }
                    .mapNotNull { decodeMarker(it.payload) }
                    .filter { it.hasValidLocation && !it.deactivated }
                    .distinctBy { it.id }
            }
        }
    }

    override suspend fun removeFavorite(origin: String, ownerPublicId: String, id: Long) {
        if (origin.isBlank() || ownerPublicId.isBlank() || id <= 0L) return
        privateGate.withLock {
            runCacheOp { dao.deleteFavorite(origin, ownerPublicId, id) }
        }
    }

    override suspend fun pruneOtherOwners(origin: String, activeOwnerPublicId: String) {
        if (origin.isBlank() || activeOwnerPublicId.isBlank()) return
        privateGate.withLock {
            runCacheOp { dao.deleteOtherOwners(origin, activeOwnerPublicId) }
        }
    }

    override suspend fun clearPrivateUpTo(upToGeneration: Long) {
        privateGate.withLock {
            runCacheOp { dao.deleteFavoritesInvalidated(instanceId, upToGeneration) }
        }
    }

    override suspend fun clearAllPrivate() {
        val upTo = beginPrivateInvalidation()
        privateGate.withLock {
            runCacheOp { dao.deleteFavoritesInvalidated(instanceId, upTo) }
        }
    }

    private inline fun runCacheOp(block: () -> Unit) {
        try {
            block()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            // Disposable read-cache failures must never block user actions.
        }
    }

    private inline fun <T> runCacheOp(default: T, block: () -> T): T = try {
        block()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Throwable) {
        default
    }

    private fun decodeMarker(payload: String): Marker? = runCatching {
        LycorisJson.decodeFromString<Marker>(payload)
    }.getOrNull()
}
