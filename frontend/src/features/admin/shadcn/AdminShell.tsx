import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, NavLink, useLocation, useNavigate } from 'react-router'
import { Dialog } from 'radix-ui'
import {
    ArrowLeft,
    ClipboardCheck,
    Command,
    Flag,
    History,
    Languages,
    LayoutDashboard,
    MapPin,
    Moon,
    PanelLeft,
    Search,
    Sun,
    Users,
    X,
} from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { useLanguage } from '@/shared/i18n'
import type { User } from '@/shared/api/users'
import { useAdminUi } from '../ui'
import { Badge, Separator, ShadcnButton } from './primitives'

const THEME_KEY = 'lycoris.admin.theme'
const SIDEBAR_KEY = 'lycoris.admin.sidebar'

const AdminThemeContext = createContext<'light' | 'dark'>('light')

export function useAdminShellTheme() {
    return useContext(AdminThemeContext)
}

type NavItem = {
    path: string
    labelKey: string
    icon: typeof LayoutDashboard
    badge?: number | undefined
    matchRoot?: boolean
}

type NavGroup = {
    titleKey: string
    items: NavItem[]
}

function readStoredTheme(): 'light' | 'dark' {
    if (typeof window === 'undefined') return 'light'
    try {
        const stored = window.localStorage.getItem(THEME_KEY)
        return stored === 'dark' ? 'dark' : 'light'
    } catch {
        return 'light'
    }
}

function readStoredSidebarOpen(): boolean {
    if (typeof window === 'undefined') return true
    try {
        return window.localStorage.getItem(SIDEBAR_KEY) !== 'collapsed'
    } catch {
        return true
    }
}

export function useAdminTheme() {
    const [theme, setTheme] = useState<'light' | 'dark'>(readStoredTheme)
    const toggleTheme = () => {
        setTheme((current) => {
            const next = current === 'dark' ? 'light' : 'dark'
            try {
                window.localStorage.setItem(THEME_KEY, next)
            } catch {
                // Ignore blocked storage in private contexts.
            }
            return next
        })
    }
    return { theme, toggleTheme }
}

export function AdminShell({
    user,
    pendingCount,
    pendingReportsCount,
    theme,
    onToggleTheme,
    onBackToMap,
    footer,
    children,
}: {
    user: User | null | undefined
    pendingCount?: number | undefined
    pendingReportsCount?: number | undefined
    theme: 'light' | 'dark'
    onToggleTheme: () => void
    onBackToMap: () => void
    footer?: ReactNode
    children: ReactNode
}) {
    const ui = useAdminUi()
    const { setPreference } = useLanguage()
    const location = useLocation()
    const navigate = useNavigate()
    const [collapsed, setCollapsed] = useState(() => !readStoredSidebarOpen())
    const [mobileOpen, setMobileOpen] = useState(false)
    const [commandOpen, setCommandOpen] = useState(false)
    const [commandQuery, setCommandQuery] = useState('')

    const groups: NavGroup[] = useMemo(
        () => [
            {
                titleKey: 'General',
                items: [
                    {
                        path: '/admin/overview',
                        labelKey: 'Overview',
                        icon: LayoutDashboard,
                    },
                ],
            },
            {
                titleKey: 'Moderation',
                items: [
                    {
                        path: '/admin/review',
                        labelKey: 'Review',
                        icon: ClipboardCheck,
                        badge: pendingCount,
                        matchRoot: true,
                    },
                    {
                        path: '/admin/reports',
                        labelKey: 'Reports',
                        icon: Flag,
                        badge: pendingReportsCount,
                    },
                    {
                        path: '/admin/all',
                        labelKey: 'All places',
                        icon: MapPin,
                    },
                ],
            },
            {
                titleKey: 'System',
                items: [
                    {
                        path: '/admin/usr',
                        labelKey: 'Users',
                        icon: Users,
                    },
                    {
                        path: '/admin/log',
                        labelKey: 'Records',
                        icon: History,
                    },
                ],
            },
        ],
        [pendingCount, pendingReportsCount],
    )

    const allNavItems = useMemo(() => groups.flatMap((group) => group.items), [groups])

    const currentSectionTitle = useMemo(() => {
        const matched = allNavItems.find(
            (item) =>
                location.pathname === item.path ||
                (item.matchRoot && location.pathname === '/admin'),
        )
        return matched ? ui.message(matched.labelKey) : ui.message('Administration')
    }, [allNavItems, location.pathname, ui])

    useEffect(() => {
        setMobileOpen(false)
    }, [location.pathname])

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
                event.preventDefault()
                setCommandOpen((open) => !open)
            }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [])

    const toggleSidebar = () => {
        setCollapsed((prev) => {
            const next = !prev
            try {
                window.localStorage.setItem(SIDEBAR_KEY, next ? 'collapsed' : 'open')
            } catch {
                // Ignore blocked storage.
            }
            return next
        })
    }

    const switchLanguage = () => {
        const next = ui.language === 'zh' ? 'en' : 'zh'
        setPreference(next)
        const params = new URLSearchParams(location.search)
        params.set('lang', next)
        navigate(`${location.pathname}?${params.toString()}`, { replace: true })
    }

    const filteredCommands = useMemo(() => {
        const q = commandQuery.trim().toLowerCase()
        if (!q) return allNavItems
        return allNavItems.filter(
            (item) =>
                ui.message(item.labelKey).toLowerCase().includes(q) ||
                item.labelKey.toLowerCase().includes(q) ||
                item.path.toLowerCase().includes(q),
        )
    }, [allNavItems, commandQuery, ui])

    const displayName = user?.nickname || user?.username || ui.message('Admin')
    const initials = displayName.slice(0, 2).toUpperCase()

    const renderSidebarBody = (compact: boolean) => (
        <div className="flex h-full flex-col">
            <div className="flex h-16 items-center gap-2.5 border-b border-[var(--sa-sidebar-border)] px-3.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--sa-primary)] text-[var(--sa-primary-foreground)]">
                    <MapPin className="h-4 w-4" aria-hidden="true" />
                </div>
                {!compact && (
                    <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold leading-tight">Lycoris</div>
                        <div className="truncate text-xs text-[var(--sa-muted-foreground)]">
                            {ui.message('Admin Console')}
                        </div>
                    </div>
                )}
            </div>

            <nav
                aria-label={ui.message('Administration')}
                className="flex-1 space-y-5 overflow-y-auto px-2.5 py-4"
            >
                {groups.map((group) => (
                    <div key={group.titleKey} className="space-y-1">
                        {!compact && (
                            <div className="px-2.5 pb-1 text-[11px] font-medium tracking-wider text-[var(--sa-muted-foreground)] uppercase">
                                {ui.message(group.titleKey)}
                            </div>
                        )}
                        {group.items.map((item) => {
                            const Icon = item.icon
                            const active =
                                location.pathname === item.path ||
                                (item.matchRoot && location.pathname === '/admin')
                            return (
                                <NavLink
                                    key={item.path}
                                    to={`${item.path}?lang=${ui.language}`}
                                    title={compact ? ui.message(item.labelKey) : undefined}
                                    className={cn(
                                        'group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium no-underline transition-colors',
                                        compact && 'justify-center px-2',
                                        active
                                            ? 'selected bg-[var(--sa-sidebar-accent)] text-[var(--sa-sidebar-accent-foreground)]'
                                            : 'text-[var(--sa-muted-foreground)] hover:bg-[var(--sa-sidebar-accent)] hover:text-[var(--sa-sidebar-accent-foreground)]',
                                    )}
                                >
                                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                                    {!compact && (
                                        <span className="truncate">
                                            {ui.message(item.labelKey)}
                                        </span>
                                    )}
                                    {!compact &&
                                        typeof item.badge === 'number' &&
                                        item.badge > 0 && (
                                            <Badge
                                                variant={active ? 'default' : 'secondary'}
                                                className="ml-auto px-1.5 py-0 text-[11px]"
                                            >
                                                {item.badge}
                                            </Badge>
                                        )}
                                </NavLink>
                            )
                        })}
                    </div>
                ))}
            </nav>

            <div className="border-t border-[var(--sa-sidebar-border)] p-3 space-y-2">
                <Link
                    to={`/?lang=${ui.language}`}
                    onClick={onBackToMap}
                    title={compact ? ui.message('Back to map') : undefined}
                    className={cn(
                        'flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-[var(--sa-muted-foreground)] no-underline transition-colors hover:bg-[var(--sa-sidebar-accent)] hover:text-[var(--sa-sidebar-accent-foreground)]',
                        compact && 'justify-center px-2',
                    )}
                >
                    <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
                    {!compact && <span>{ui.message('Back to map')}</span>}
                </Link>
                {!compact && (
                    <div className="flex items-center gap-2.5 rounded-lg bg-[var(--sa-muted)]/60 px-2.5 py-2">
                        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--sa-primary)] text-[11px] font-semibold text-[var(--sa-primary-foreground)]">
                            {initials}
                        </div>
                        <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium">{displayName}</div>
                            <div className="truncate text-[11px] text-[var(--sa-muted-foreground)]">
                                {ui.message('Admin')}
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    )

    return (
        <div
            className={cn('shadcn-admin flex min-h-dvh w-full', theme === 'dark' && 'dark')}
            lang={ui.language}
        >
            {/* Desktop collapsible sidebar (satnaing/shadcn-admin AppSidebar) */}
            <aside
                className={cn(
                    'hidden shrink-0 border-r border-[var(--sa-sidebar-border)] bg-[var(--sa-sidebar)] text-[var(--sa-sidebar-foreground)] transition-[width] duration-200 md:sticky md:top-0 md:flex md:h-dvh md:flex-col',
                    collapsed ? 'w-16' : 'w-60',
                )}
            >
                {renderSidebarBody(collapsed)}
            </aside>

            {/* Mobile slide-over drawer backed by Radix Dialog (focus trap, Escape, focus restore) */}
            <Dialog.Root open={mobileOpen} onOpenChange={setMobileOpen}>
                <Dialog.Portal>
                    <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] md:hidden" />
                    <Dialog.Content
                        aria-describedby={undefined}
                        className={cn(
                            'shadcn-admin fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r border-[var(--sa-sidebar-border)] bg-[var(--sa-sidebar)] text-[var(--sa-sidebar-foreground)] shadow-xl outline-none md:hidden',
                            theme === 'dark' && 'dark',
                        )}
                        lang={ui.language}
                    >
                        <Dialog.Title className="sr-only">{ui.message('Navigation')}</Dialog.Title>
                        <div className="absolute top-3.5 right-3">
                            <Dialog.Close asChild>
                                <ShadcnButton
                                    variant="ghost"
                                    size="icon"
                                    aria-label={ui.message('Close')}
                                >
                                    <X className="h-4 w-4" />
                                </ShadcnButton>
                            </Dialog.Close>
                        </div>
                        {renderSidebarBody(false)}
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>

            {/* Main content inset */}
            <div className="flex min-w-0 flex-1 flex-col bg-[var(--sa-background)]">
                <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b border-[var(--sa-border)] bg-[var(--sa-background)]/90 px-3 backdrop-blur-md sm:h-16 sm:gap-3 sm:px-6">
                    <ShadcnButton
                        variant="outline"
                        size="icon"
                        className="hidden md:inline-flex"
                        aria-label={ui.message('Toggle sidebar')}
                        onClick={toggleSidebar}
                    >
                        <PanelLeft className="h-4 w-4" />
                    </ShadcnButton>
                    <ShadcnButton
                        variant="outline"
                        size="icon"
                        className="md:hidden"
                        aria-label={ui.message('Toggle sidebar')}
                        onClick={() => setMobileOpen(true)}
                    >
                        <PanelLeft className="h-4 w-4" />
                    </ShadcnButton>
                    <Separator orientation="vertical" />
                    <h1
                        id="admin-title"
                        tabIndex={-1}
                        className="truncate text-base font-semibold tracking-tight sm:text-lg"
                    >
                        {currentSectionTitle}
                    </h1>

                    <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
                        <button
                            type="button"
                            onClick={() => {
                                setCommandQuery('')
                                setCommandOpen(true)
                            }}
                            aria-label={ui.message('Quick search')}
                            className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-[var(--sa-border)] bg-[var(--sa-background)] text-xs text-[var(--sa-muted-foreground)] shadow-2xs transition-colors hover:bg-[var(--sa-accent)] hover:text-[var(--sa-accent-foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sa-ring)] sm:w-48 sm:justify-between sm:bg-[var(--sa-muted)]/50 sm:px-3 lg:w-64"
                        >
                            <span className="flex items-center gap-2 truncate">
                                <Search className="h-4 w-4 shrink-0 sm:h-3.5 sm:w-3.5" />
                                <span className="hidden truncate sm:inline">
                                    {ui.message('Quick search')}
                                </span>
                            </span>
                            <kbd className="pointer-events-none hidden h-5 items-center gap-0.5 rounded border border-[var(--sa-border)] bg-[var(--sa-background)] px-1.5 font-mono text-[10px] font-medium sm:inline-flex">
                                <Command className="h-2.5 w-2.5" />K
                            </kbd>
                        </button>

                        <ShadcnButton
                            variant="outline"
                            size="sm"
                            aria-label={ui.message('Switch language')}
                            onClick={switchLanguage}
                        >
                            <Languages className="h-3.5 w-3.5" />
                            <span>{ui.language === 'zh' ? 'EN' : '中文'}</span>
                        </ShadcnButton>

                        <ShadcnButton
                            variant="outline"
                            size="icon"
                            aria-label={ui.message('Toggle theme')}
                            onClick={onToggleTheme}
                        >
                            {theme === 'dark' ? (
                                <Sun className="h-4 w-4" />
                            ) : (
                                <Moon className="h-4 w-4" />
                            )}
                        </ShadcnButton>
                    </div>
                </header>

                <main className="flex-1 px-3 py-4 pb-24 sm:px-6 sm:py-6">
                    <AdminThemeContext value={theme}>{children}</AdminThemeContext>
                </main>
                {footer}
            </div>

            {/* Global Cmd+K Command Palette backed by Radix Dialog */}
            <Dialog.Root open={commandOpen} onOpenChange={setCommandOpen}>
                <Dialog.Portal>
                    <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px]" />
                    <Dialog.Content
                        aria-describedby={undefined}
                        className={cn(
                            'shadcn-admin fixed top-20 left-1/2 z-50 min-h-0 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 overflow-hidden rounded-xl border border-[var(--sa-border)] bg-[var(--sa-popover)] text-[var(--sa-popover-foreground)] shadow-2xl outline-none',
                            theme === 'dark' && 'dark',
                        )}
                        lang={ui.language}
                    >
                        <Dialog.Title className="sr-only">
                            {ui.message('Quick search')}
                        </Dialog.Title>
                        <div className="flex items-center gap-2 border-b border-[var(--sa-border)] px-3.5 py-2.5">
                            <Search className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                            <input
                                autoFocus
                                value={commandQuery}
                                onChange={(event) => setCommandQuery(event.target.value)}
                                placeholder={ui.message('Search commands or places…')}
                                className="w-full border-0 bg-transparent text-base text-[var(--sa-foreground)] outline-none placeholder:text-[var(--sa-muted-foreground)] sm:text-sm"
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter' && commandQuery.trim()) {
                                        event.preventDefault()
                                        setCommandOpen(false)
                                        navigate(
                                            `/admin/all?q=${encodeURIComponent(commandQuery.trim())}&lang=${ui.language}`,
                                        )
                                    }
                                }}
                            />
                            <Dialog.Close asChild>
                                <ShadcnButton
                                    variant="ghost"
                                    size="icon"
                                    aria-label={ui.message('Close')}
                                >
                                    <X className="h-4 w-4" />
                                </ShadcnButton>
                            </Dialog.Close>
                        </div>

                        <div className="max-h-80 space-y-2 overflow-y-auto p-2">
                            {commandQuery.trim() && (
                                <div>
                                    <div className="px-2 py-1 text-[11px] font-medium text-[var(--sa-muted-foreground)]">
                                        {ui.message('Actions')}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const q = commandQuery.trim()
                                            setCommandOpen(false)
                                            navigate(
                                                `/admin/all?q=${encodeURIComponent(q)}&lang=${ui.language}`,
                                            )
                                        }}
                                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-[var(--sa-accent)]"
                                    >
                                        <Search className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                        <span>
                                            {ui.message('Jump to places search')}: “
                                            {commandQuery.trim()}”
                                        </span>
                                    </button>
                                </div>
                            )}

                            <div>
                                <div className="px-2 py-1 text-[11px] font-medium text-[var(--sa-muted-foreground)]">
                                    {ui.message('Navigation')}
                                </div>
                                {filteredCommands.length === 0 ? (
                                    <div className="px-2.5 py-4 text-center text-xs text-[var(--sa-muted-foreground)]">
                                        {ui.message('No matching commands.')}
                                    </div>
                                ) : (
                                    filteredCommands.map((item) => {
                                        const Icon = item.icon
                                        return (
                                            <button
                                                key={item.path}
                                                type="button"
                                                onClick={() => {
                                                    setCommandOpen(false)
                                                    navigate(`${item.path}?lang=${ui.language}`)
                                                }}
                                                className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-[var(--sa-accent)]"
                                            >
                                                <Icon className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                                <span>{ui.message(item.labelKey)}</span>
                                            </button>
                                        )
                                    })
                                )}
                            </div>
                        </div>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </div>
    )
}
