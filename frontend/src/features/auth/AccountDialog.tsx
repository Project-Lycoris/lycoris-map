import { useUi } from '@/shared/i18n/ui'
import { Dialog } from 'radix-ui'
import { useAccountFlow } from './AccountFlow'
import { useSession } from './SessionProvider'
import { useMobileLayout } from '@/layouts/useMobileLayout'
import { DesignButton } from '@/shared/ui/design-primitives'
import { BackIcon, CloseIcon } from '@/shared/ui/icons'
import { AuthForm } from './AuthForm'
import './account.css'
import { ProfilePanel, MyPlacesPanel } from '@/features/profile/ProfilePanel'
import type { PlaceBrowse } from '@/features/places/usePlaceBrowse'
import type { Marker } from '@/shared/api/markers'

export function AccountDialog({
    browse,
    onSelect,
}: {
    browse: PlaceBrowse
    onSelect: (place: Marker, focus: string) => void
}) {
    const ui = useUi()
    const flow = useAccountFlow(),
        session = useSession(),
        mobile = useMobileLayout()
    if (!flow) return null
    const view = flow.view
    const deletingBusy = session.busyAction === 'delete'
    const showBack = view === 'password' || view === 'created' || view === 'delete'
    const title =
        view === 'reset'
            ? 'Reset Password'
            : view === 'register'
              ? 'Register'
              : view === 'login'
                ? 'Login'
                : view === 'password'
                  ? 'Change Password'
                  : view === 'delete'
                    ? 'Delete Account'
                    : view === 'created'
                      ? 'My Places'
                      : 'Account'
    return (
        <Dialog.Root
            open={view !== null}
            onOpenChange={(open) => {
                if (!open && !deletingBusy) flow.close()
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className="account-overlay" />
                <Dialog.Content
                    className={`account-dialog ${mobile ? 'account-mobile' : 'account-desktop'} account-${view}`}
                    data-account-dialog
                    aria-labelledby="account-title"
                    aria-describedby={undefined}
                    onOpenAutoFocus={(event) => {
                        event.preventDefault()
                        document.getElementById('account-title')?.focus()
                    }}
                    onCloseAutoFocus={(event) => {
                        event.preventDefault()
                        flow.restoreFocus()
                    }}
                    onEscapeKeyDown={(event) => {
                        event.stopPropagation()
                        if (deletingBusy) event.preventDefault()
                    }}
                    onPointerDownOutside={(event) => {
                        if (deletingBusy) event.preventDefault()
                    }}
                >
                    {mobile && (
                        <Dialog.Close asChild>
                            <DesignButton
                                className="account-sheet-handle"
                                aria-label={ui.text('Close panel')}
                                disabled={deletingBusy}
                            >
                                <span />
                            </DesignButton>
                        </Dialog.Close>
                    )}
                    {showBack && (
                        <DesignButton
                            className="account-back"
                            aria-label={ui.text('Back to account')}
                            disabled={deletingBusy}
                            onClick={() => {
                                flow.notify(null)
                                flow.setView('profile')
                            }}
                        >
                            <BackIcon size={22} />
                        </DesignButton>
                    )}
                    <Dialog.Close asChild>
                        <DesignButton
                            className="account-close"
                            aria-label={ui.text('Close account window')}
                            disabled={deletingBusy}
                        >
                            <CloseIcon size={22} />
                        </DesignButton>
                    </Dialog.Close>
                    <div className="account-dialog-scroll">
                        <div className="account-dialog-inner">
                            <Dialog.Title id="account-title" tabIndex={-1}>
                                {ui.message(title)}
                            </Dialog.Title>
                            {(view === 'login' || view === 'register' || view === 'reset') && (
                                <AuthForm
                                    key={view}
                                    register={view === 'register'}
                                    reset={view === 'reset'}
                                />
                            )}
                            {(view === 'profile' || view === 'password' || view === 'delete') && (
                                <ProfilePanel
                                    password={view === 'password'}
                                    deleting={view === 'delete'}
                                />
                            )}
                            {view === 'created' && (
                                <MyPlacesPanel
                                    browse={browse}
                                    mobile={mobile}
                                    onSelect={onSelect}
                                />
                            )}
                        </div>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    )
}
