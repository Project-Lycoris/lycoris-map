import type { ContributionSnapshot } from './ContributionStore'
import type { MarkerCreate, MarkerText } from '@/shared/api/markerWrites'
export type SavedDraft = {
    id: string
    owner: string
    // Pre-versioned records exist and start at revision 0. Only a new UUID expects no row.
    revision?: number
    updatedAt: number
    snapshot: ContributionSnapshot
    frozen: MarkerCreate | MarkerText | null
    photoIds: string[]
    uploadedCount: number
}
export type DraftSummary = { id: string; title: string; updatedAt: number; revision: number }
export class DraftConflict extends Error {}
export interface DraftJournal {
    list(owner: string): Promise<SavedDraft[]>
    put(value: SavedDraft, expected: number | null): Promise<void>
    remove(id: string, owner: string, expected?: number): Promise<void>
    clearOwner?(owner: string): Promise<void>
}
/** IndexedDB stores Files and the exact retry receipt together in one transaction. */
export class BrowserDraftJournal implements DraftJournal {
    private async database(): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            // Upgrade in place. Older clients explicitly opening v1 cannot bypass
            // revision checks with an unconditional put after this upgrade.
            const request = indexedDB.open('lycoris-contributions', 2)
            request.onupgradeneeded = (event) => {
                if (event.oldVersion === 0)
                    request.result.createObjectStore('drafts', { keyPath: 'id' })
            }
            request.onerror = () => reject(request.error)
            request.onsuccess = () => resolve(request.result)
        })
    }
    async list(owner: string) {
        const db = await this.database()
        try {
            const rows = await new Promise<SavedDraft[]>((resolve, reject) => {
                const request = db.transaction('drafts').objectStore('drafts').getAll()
                request.onsuccess = () => resolve(request.result as SavedDraft[])
                request.onerror = () => reject(request.error)
            })
            return rows
                .filter((row) => row.owner === owner)
                .sort((a, b) => b.updatedAt - a.updatedAt)
        } finally {
            db.close()
        }
    }
    async put(value: SavedDraft, expected: number | null) {
        await this.compareAndWrite(value.id, value.owner, expected, (store) => {
            store.put({ ...value, revision: (expected ?? 0) + 1 })
        })
    }
    async remove(id: string, owner: string, expected?: number) {
        await this.compareAndWrite(id, owner, expected, (store) => store.delete(id))
    }
    // The read and conditional write must share one readwrite transaction across tabs.
    // Once removed, a previously loaded row never matches, even for legacy revision 0.
    private async compareAndWrite(
        id: string,
        owner: string,
        expected: number | null | undefined,
        action: (store: IDBObjectStore) => void,
    ) {
        let conflict = false
        await this.write((store) => {
            const get = store.get(id)
            get.onsuccess = () => {
                const current = get.result as SavedDraft | undefined
                const actual = current ? (current.revision ?? 0) : null
                if (
                    (current && current.owner !== owner) ||
                    (expected !== undefined && expected !== actual)
                ) {
                    conflict = true
                    return
                }
                action(store)
            }
        })
        if (conflict) throw new DraftConflict()
    }
    async clearOwner(owner: string) {
        await this.write((store) => {
            const getAll = store.getAll()
            getAll.onsuccess = () => {
                const rows = (getAll.result as SavedDraft[] | undefined) ?? []
                for (const row of rows) {
                    if (row.owner === owner) store.delete(row.id)
                }
            }
        })
    }
    private async write(action: (store: IDBObjectStore) => void) {
        const db = await this.database()
        try {
            await new Promise<void>((resolve, reject) => {
                const transaction = db.transaction('drafts', 'readwrite')
                transaction.oncomplete = () => resolve()
                transaction.onerror = () => reject(transaction.error)
                transaction.onabort = () => reject(transaction.error)
                action(transaction.objectStore('drafts'))
            })
        } finally {
            db.close()
        }
    }
}
