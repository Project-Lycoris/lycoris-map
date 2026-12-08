package com.lycoris.maps.core.device

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collect

/**
 * Collect on the main thread while the map is STARTED.
 * Starts device heading sensing immediately upon entering the foreground (triggering any OEM
 * motion/orientation prompt on entry and pre-warming the compass) and feeds valid location fixes
 * into true-north declination correction; cancellation releases the sensors on ON_STOP.
 */
internal suspend fun collectLocatedHeading(
    locations: Flow<LocationState>,
    nowNanos: () -> Long,
    updateLocation: (DeviceLocation?) -> Unit,
    startHeading: () -> Unit,
    stopHeading: () -> Unit,
    retryHeadingIfInactive: () -> Unit = {},
) {
    startHeading()
    var hadFix = false
    try {
        locations.collect { location ->
            val fix = location.fix?.takeIf {
                location.permission != LocationPermission.NONE &&
                    location.status in setOf(LocationStatus.READY, LocationStatus.ACQUIRING) &&
                    LocationFixPolicy.isValid(it, nowNanos())
            }
            updateLocation(fix)
            if (fix != null && !hadFix) {
                hadFix = true
                // Bounded retry once the first valid fix arrives in case an OEM sensor grant
                // took effect without pausing/resuming the Activity.
                retryHeadingIfInactive()
            } else if (fix == null) {
                hadFix = false
            }
        }
    } finally {
        stopHeading()
    }
}
