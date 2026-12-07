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
import com.lycoris.maps.core.model.GeoBounds
import com.lycoris.maps.core.model.Language
import com.lycoris.maps.core.model.Marker
import com.lycoris.maps.core.network.LycorisJson
import java.io.File
import java.util.concurrent.atomic.AtomicLong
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

    fun privateGeneration(): Long
    /** Synchronously rotates the private generation so prior in-flight writes are rejected immediately. */
    fun advancePrivateGeneration(): Long
    suspend fun saveFavorites(origin: String, ownerPublicId: String, language: Language, markers: List<Marker>, generation: Long)
    suspend fun loadFavorites(origin: String, ownerPublicId: String, language: Language): List<Marker>
    suspend fun removeFavorite(origin: String, ownerPublicId: String, id: Long)
    /** Deletes all private cache rows belonging to generations <= [upToGeneration]. */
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
    indices = [Index(value = ["origin", "ownerPublicId", "language"]), Index(value = ["cacheGeneration"])],
)
data class CachedFavoritePlaceEntity(
    val origin: String,
    val ownerPublicId: String,
    val language: String,
    val markerId: Long,
    val sortOrder: Int,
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

    @Query(
        "DELETE FROM cached_public_places WHERE origin = :origin AND language = :language " +
            "AND markerId NOT IN (SELECT markerId FROM cached_public_places WHERE origin = :origin AND language = :language ORDER BY savedAt DESC LIMIT :limit)",
    )
    suspend fun trimPublic(origin: String, language: String, limit: Int)

    @Query("DELETE FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId = :owner AND language = :language")
    suspend fun deleteFavoritesForScope(origin: String, owner: String, language: String)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertFavorites(items: List<CachedFavoritePlaceEntity>)

    @Query("SELECT * FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId = :owner AND language = :language ORDER BY sortOrder ASC")
    suspend fun queryFavorites(origin: String, owner: String, language: String): List<CachedFavoritePlaceEntity>

    @Query("DELETE FROM cached_favorite_places WHERE origin = :origin AND ownerPublicId = :owner AND markerId = :id")
    suspend fun deleteFavorite(origin: String, owner: String, id: Long)

    @Query("DELETE FROM cached_favorite_places WHERE cacheGeneration <= :upToGeneration")
    suspend fun deleteFavoritesUpTo(upToGeneration: Long)

    @Query("DELETE FROM cached_favorite_places")
    suspend fun clearAllFavorites()
}

@Database(
    entities = [CachedPublicPlaceEntity::class, CachedFavoritePlaceEntity::class],
    version = 1,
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
) : OfflineReadCache {
    private val privateGen = AtomicLong(0L)
    private val privateGate = Mutex()

    override suspend fun savePublicMarkers(origin: String, language: Language, markers: List<Marker>) {
        if (origin.isBlank()) return
        val publicOnly = markers.filter { it.hasValidLocation && it.publiclyVisible }
        if (publicOnly.isEmpty()) return
        val now = System.currentTimeMillis()
        runCatching {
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
        return runCatching {
            bounds.segments().flatMap { seg ->
                dao.queryPublicInBounds(origin, language.tag, seg.south, seg.north, seg.west, seg.east)
            }.mapNotNull { decodeMarker(it.payload) }
                .filter { it.hasValidLocation && it.publiclyVisible }
                .distinctBy { it.id }
        }.getOrDefault(emptyList())
    }

    override suspend fun loadPublicMarker(origin: String, language: Language, id: Long): Marker? {
        if (origin.isBlank() || id <= 0L) return null
        return runCatching {
            dao.getPublic(origin, language.tag, id)?.let { decodeMarker(it.payload) }
                ?.takeIf { it.id == id && it.hasValidLocation && it.publiclyVisible }
        }.getOrNull()
    }

    override suspend fun removePublicMarker(origin: String, id: Long) {
        if (origin.isBlank() || id <= 0L) return
        runCatching { dao.deletePublic(origin, id) }
    }

    override fun privateGeneration(): Long = privateGen.get()

    override fun advancePrivateGeneration(): Long = privateGen.incrementAndGet()

    override suspend fun saveFavorites(
        origin: String,
        ownerPublicId: String,
        language: Language,
        markers: List<Marker>,
        generation: Long,
    ) {
        if (origin.isBlank() || ownerPublicId.isBlank()) return
        privateGate.withLock {
            if (privateGen.get() != generation) return
            val now = System.currentTimeMillis()
            runCatching {
                dao.deleteFavoritesForScope(origin, ownerPublicId, language.tag)
                if (markers.isNotEmpty()) {
                    dao.upsertFavorites(markers.mapIndexed { index, marker ->
                        CachedFavoritePlaceEntity(
                            origin = origin,
                            ownerPublicId = ownerPublicId,
                            language = language.tag,
                            markerId = marker.id,
                            sortOrder = index,
                            cacheGeneration = generation,
                            payload = LycorisJson.encodeToString(marker),
                            savedAt = now,
                        )
                    })
                }
            }
        }
    }

    override suspend fun loadFavorites(origin: String, ownerPublicId: String, language: Language): List<Marker> {
        if (origin.isBlank() || ownerPublicId.isBlank()) return emptyList()
        return privateGate.withLock {
            runCatching {
                val activeGen = privateGen.get()
                dao.queryFavorites(origin, ownerPublicId, language.tag)
                    .filter { it.cacheGeneration == activeGen }
                    .mapNotNull { decodeMarker(it.payload) }
                    .filter { it.hasValidLocation && !it.deactivated }
                    .distinctBy { it.id }
            }.getOrDefault(emptyList())
        }
    }

    override suspend fun removeFavorite(origin: String, ownerPublicId: String, id: Long) {
        if (origin.isBlank() || ownerPublicId.isBlank() || id <= 0L) return
        privateGate.withLock {
            runCatching { dao.deleteFavorite(origin, ownerPublicId, id) }
        }
    }

    override suspend fun clearPrivateUpTo(upToGeneration: Long) {
        privateGate.withLock {
            runCatching { dao.deleteFavoritesUpTo(upToGeneration) }
        }
    }

    override suspend fun clearAllPrivate() {
        privateGen.incrementAndGet()
        privateGate.withLock {
            runCatching { dao.clearAllFavorites() }
        }
    }

    private fun decodeMarker(payload: String): Marker? = runCatching {
        LycorisJson.decodeFromString<Marker>(payload)
    }.getOrNull()
}
