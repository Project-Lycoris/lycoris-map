const PENDING_DELETION_KEY = 'lycoris.pending_account_deletion'
const PENDING_DELETION_TTL_MS = 24 * 60 * 60 * 1000

// Only a successful deletion response authorizes a later cleanup. Older versions
// wrote the owner before the request, so unconfirmed records must be ignored.
type PendingRecord = {
    confirmed: true
    publicId: string
    createdAt: number
}

export function markConfirmedDeletionForCleanup(publicId: string) {
    if (!publicId || typeof localStorage === 'undefined') return
    try {
        const record: PendingRecord = { confirmed: true, publicId, createdAt: Date.now() }
        localStorage.setItem(PENDING_DELETION_KEY, JSON.stringify(record))
    } catch {
        /* private browsing */
    }
}

export function readPendingAccountDeletion(): string | null {
    if (typeof localStorage === 'undefined') return null
    try {
        const raw = localStorage.getItem(PENDING_DELETION_KEY)
        if (!raw) return null
        const parsed = JSON.parse(raw) as Partial<PendingRecord>
        if (
            parsed?.confirmed !== true ||
            typeof parsed.publicId !== 'string' ||
            !parsed.publicId ||
            typeof parsed.createdAt !== 'number' ||
            Date.now() - parsed.createdAt > PENDING_DELETION_TTL_MS
        ) {
            localStorage.removeItem(PENDING_DELETION_KEY)
            return null
        }
        return parsed.publicId
    } catch {
        return null
    }
}

export function clearPendingAccountDeletion(publicId?: string) {
    if (typeof localStorage === 'undefined') return
    try {
        if (!publicId) {
            localStorage.removeItem(PENDING_DELETION_KEY)
            return
        }
        const current = readPendingAccountDeletion()
        if (!current || current === publicId) {
            localStorage.removeItem(PENDING_DELETION_KEY)
        }
    } catch {
        /* private browsing */
    }
}
