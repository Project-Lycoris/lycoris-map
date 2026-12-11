import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import {
    Area,
    AreaChart,
    Bar,
    BarChart,
    CartesianGrid,
    Legend,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts'
import {
    Activity,
    ArrowRight,
    BarChart3,
    ClipboardCheck,
    Eye,
    Flag,
    MapPin,
    RefreshCw,
    TrendingUp,
    Users,
} from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import * as api from './api'
import { useAdminUi } from './ui'
import { useAdminWork } from './work'
import {
    Badge,
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
    ShadcnButton,
    Skeleton,
} from './shadcn/primitives'

const DAY_OPTIONS = [
    { days: 7, labelKey: 'Last 7 days' },
    { days: 30, labelKey: 'Last 30 days' },
    { days: 90, labelKey: 'Last 90 days' },
] as const

const CATEGORY_META: Record<string, { labelKey: string; color: string }> = {
    accessible_toilet: { labelKey: 'Accessible toilet', color: '#3b82f6' },
    baby_room: { labelKey: 'Nursing room', color: '#f59e0b' },
    friendly_clinic: { labelKey: 'Friendly clinic', color: '#10b981' },
    self_definition: { labelKey: 'Other', color: '#8b5cf6' },
}

function shortDate(isoDate: string): string {
    return isoDate.length >= 10 ? isoDate.slice(5) : isoDate
}

export function OverviewDashboard() {
    const ui = useAdminUi()
    const work = useAdminWork()
    const navigate = useNavigate()
    const [days, setDays] = useState<number>(30)
    const [chartKind, setChartKind] = useState<'area' | 'bar'>('area')

    const statsQuery = useQuery({
        queryKey: [...work.prefix, 'stats', days],
        queryFn: ({ signal }) =>
            work.run((runSignal) => api.readAdminStats(days, runSignal), signal),
        retry: false,
    })

    const missingRoute = statsQuery.isError && api.isMissingRoute(statsQuery.error)
    const stats = statsQuery.data

    const totalCategoryCount =
        stats?.categoryBreakdown.reduce((acc, item) => acc + item.count, 0) ?? 0
    const hasAnyTraffic = stats?.dailyTraffic.some((point) => point.total > 0) ?? false
    const trafficTotals = stats?.dailyTraffic.reduce(
        (acc, point) => ({
            total: acc.total + point.total,
            mapViews: acc.mapViews + point.mapViews,
            placeViews: acc.placeViews + point.placeViews,
            searches: acc.searches + point.searches,
            nearbyQueries: acc.nearbyQueries + point.nearbyQueries,
        }),
        { total: 0, mapViews: 0, placeViews: 0, searches: 0, nearbyQueries: 0 },
    )
    const activityTotals = stats?.dailyActivity.reduce(
        (acc, point) => ({
            newMarkers: acc.newMarkers + point.newMarkers,
            approved: acc.approved + point.approved,
            rejected: acc.rejected + point.rejected,
        }),
        { newMarkers: 0, approved: 0, rejected: 0 },
    )

    return (
        <section className="space-y-6">
            {/* Top Dashboard Action Row (satnaing/shadcn-admin style) */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-2xl font-bold tracking-tight">{ui.message('Dashboard')}</h2>
                    <p className="mt-0.5 text-sm text-[var(--sa-muted-foreground)]">
                        {ui.message(
                            'Daily uncached backend requests for map loads, place details, searches, and nearby queries',
                        )}
                    </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <div
                        role="group"
                        aria-label={ui.message('Overview')}
                        className="inline-flex rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] p-0.5"
                    >
                        {DAY_OPTIONS.map((opt) => (
                            <button
                                key={opt.days}
                                type="button"
                                aria-pressed={days === opt.days}
                                onClick={() => setDays(opt.days)}
                                className={cn(
                                    'cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                                    days === opt.days
                                        ? 'bg-[var(--sa-background)] text-[var(--sa-foreground)] shadow-xs'
                                        : 'text-[var(--sa-muted-foreground)] hover:text-[var(--sa-foreground)]',
                                )}
                            >
                                {ui.message(opt.labelKey)}
                            </button>
                        ))}
                    </div>

                    <ShadcnButton
                        variant="outline"
                        size="sm"
                        onClick={() => void statsQuery.refetch()}
                        disabled={statsQuery.isFetching}
                    >
                        <RefreshCw
                            className={cn('h-3.5 w-3.5', statsQuery.isFetching && 'animate-spin')}
                        />
                        <span>{ui.message('Refresh')}</span>
                    </ShadcnButton>

                    {stats && (stats.summary.pendingReports ?? 0) > 0 && (
                        <ShadcnButton
                            variant="outline"
                            size="sm"
                            onClick={() => navigate(`/admin/reports?lang=${ui.language}`)}
                        >
                            <Flag className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{ui.message('Open reports')}</span>
                            <Badge variant="warning" className="ml-0.5">
                                {stats.summary.pendingReports}
                            </Badge>
                        </ShadcnButton>
                    )}

                    <ShadcnButton
                        size="sm"
                        onClick={() => navigate(`/admin/review?lang=${ui.language}`)}
                    >
                        <span>{ui.message('Open review queue')}</span>
                        {stats && stats.summary.totalPending > 0 && (
                            <Badge variant="secondary" className="ml-0.5">
                                {stats.summary.totalPending}
                            </Badge>
                        )}
                        <ArrowRight className="h-3.5 w-3.5" />
                    </ShadcnButton>
                </div>
            </div>

            {missingRoute ? (
                <Card>
                    <CardHeader>
                        <CardTitle>{ui.message('Server update required')}</CardTitle>
                        <CardDescription>
                            {ui.message('Server update required for traffic analytics')}
                        </CardDescription>
                    </CardHeader>
                    <CardContent>
                        <ShadcnButton
                            variant="outline"
                            size="sm"
                            onClick={() => navigate(`/admin/review?lang=${ui.language}`)}
                        >
                            {ui.message('Open review queue')}
                        </ShadcnButton>
                    </CardContent>
                </Card>
            ) : statsQuery.isError ? (
                <Card>
                    <CardContent className="flex flex-wrap items-center justify-between gap-3 pt-5">
                        <p className="text-sm text-[var(--sa-muted-foreground)]">
                            {ui.message('The request failed. Refresh and try again.')}
                        </p>
                        <ShadcnButton
                            variant="outline"
                            size="sm"
                            onClick={() => void statsQuery.refetch()}
                        >
                            {ui.message('Refresh')}
                        </ShadcnButton>
                    </CardContent>
                </Card>
            ) : statsQuery.isLoading || !stats ? (
                <div className="space-y-4" aria-label={ui.message('Loading analytics…')}>
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        {[0, 1, 2, 3].map((i) => (
                            <Card key={i}>
                                <CardHeader className="pb-2">
                                    <Skeleton className="h-4 w-24" />
                                </CardHeader>
                                <CardContent className="space-y-2">
                                    <Skeleton className="h-8 w-20" />
                                    <Skeleton className="h-3 w-36" />
                                </CardContent>
                            </Card>
                        ))}
                    </div>
                    <div className="grid gap-4 lg:grid-cols-7">
                        <Card className="lg:col-span-4">
                            <CardContent className="pt-6">
                                <Skeleton className="h-72 w-full" />
                            </CardContent>
                        </Card>
                        <Card className="lg:col-span-3">
                            <CardContent className="pt-6">
                                <Skeleton className="h-72 w-full" />
                            </CardContent>
                        </Card>
                    </div>
                </div>
            ) : (
                <>
                    {/* 4 KPI Cards (satnaing/shadcn-admin Dashboard KPI row) */}
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <Card>
                            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                                <CardTitle className="font-medium">
                                    {ui.message('Today requests')}
                                </CardTitle>
                                <Eye className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                            </CardHeader>
                            <CardContent>
                                <div className="text-2xl font-bold tabular-nums">
                                    {stats.summary.todayViews.toLocaleString()}
                                </div>
                                <p className="mt-1 text-xs text-[var(--sa-muted-foreground)]">
                                    {ui.message('7d / 30d requests')}:{' '}
                                    {stats.summary.last7DaysViews.toLocaleString()} /{' '}
                                    {stats.summary.last30DaysViews.toLocaleString()}
                                </p>
                            </CardContent>
                        </Card>

                        <Link
                            to={`/admin/review?lang=${ui.language}`}
                            className="block rounded-xl no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sa-ring)]"
                        >
                            <Card className="h-full transition-colors hover:border-[var(--sa-ring)]">
                                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                                    <CardTitle className="font-medium">
                                        {ui.message('Pending review')}
                                    </CardTitle>
                                    <ClipboardCheck className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                </CardHeader>
                                <CardContent>
                                    <div className="flex items-baseline gap-2">
                                        <span className="text-2xl font-bold tabular-nums">
                                            {stats.summary.totalPending.toLocaleString()}
                                        </span>
                                        {stats.summary.totalPending > 0 && (
                                            <Badge variant="default">{ui.message('Pending')}</Badge>
                                        )}
                                    </div>
                                    <p className="mt-1 text-xs text-[var(--sa-muted-foreground)]">
                                        {ui.message('Markers')} {stats.summary.pendingMarkers} ·{' '}
                                        {ui.message('Edits')} {stats.summary.pendingEdits} ·{' '}
                                        {ui.message('Images')} {stats.summary.pendingImages}
                                    </p>
                                </CardContent>
                            </Card>
                        </Link>

                        <Link
                            to={`/admin/all?lang=${ui.language}`}
                            className="block rounded-xl no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sa-ring)]"
                        >
                            <Card className="h-full transition-colors hover:border-[var(--sa-ring)]">
                                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                                    <CardTitle className="font-medium">
                                        {ui.message('Public places')}
                                    </CardTitle>
                                    <MapPin className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                </CardHeader>
                                <CardContent>
                                    <div className="text-2xl font-bold tabular-nums">
                                        {stats.summary.approvedMarkers.toLocaleString()}
                                    </div>
                                    <p className="mt-1 text-xs text-[var(--sa-muted-foreground)]">
                                        {ui.message('Total places')} {stats.summary.totalMarkers} ·{' '}
                                        {ui.message('Disabled places')}{' '}
                                        {stats.summary.deactivatedMarkers}
                                    </p>
                                </CardContent>
                            </Card>
                        </Link>

                        <Link
                            to={`/admin/usr?lang=${ui.language}`}
                            className="block rounded-xl no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sa-ring)]"
                        >
                            <Card className="h-full transition-colors hover:border-[var(--sa-ring)]">
                                <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                                    <CardTitle className="font-medium">
                                        {ui.message('Active accounts')}
                                    </CardTitle>
                                    <Users className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                </CardHeader>
                                <CardContent>
                                    <div className="text-2xl font-bold tabular-nums">
                                        {stats.summary.activeUsers.toLocaleString()}
                                    </div>
                                    <p className="mt-1 text-xs text-[var(--sa-muted-foreground)]">
                                        {ui.message('Total registered')}:{' '}
                                        {stats.summary.totalUsers.toLocaleString()}
                                    </p>
                                </CardContent>
                            </Card>
                        </Link>
                    </div>

                    {/* Main 7-Column Chart Grid (exact satnaing/shadcn-admin 4 + 3 proportion) */}
                    <div className="grid gap-4 lg:grid-cols-7">
                        <Card className="lg:col-span-4">
                            <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
                                <div className="space-y-1">
                                    <CardTitle className="flex items-center gap-2 text-base">
                                        <TrendingUp className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                        <span>{ui.message('Traffic overview')}</span>
                                    </CardTitle>
                                    <CardDescription>
                                        {hasAnyTraffic
                                            ? ui.message(
                                                  'Daily uncached backend requests for map loads, place details, searches, and nearby queries',
                                              )
                                            : ui.message(
                                                  'Traffic counters start accumulating after the upgraded backend is deployed.',
                                              )}
                                    </CardDescription>
                                </div>
                                <div
                                    role="group"
                                    aria-label={ui.message('Traffic overview')}
                                    className="inline-flex rounded-lg border border-[var(--sa-border)] bg-[var(--sa-muted)] p-0.5"
                                >
                                    <button
                                        type="button"
                                        aria-pressed={chartKind === 'area'}
                                        onClick={() => setChartKind('area')}
                                        className={cn(
                                            'cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium',
                                            chartKind === 'area'
                                                ? 'bg-[var(--sa-background)] text-[var(--sa-foreground)] shadow-xs'
                                                : 'text-[var(--sa-muted-foreground)]',
                                        )}
                                    >
                                        {ui.message('Area chart')}
                                    </button>
                                    <button
                                        type="button"
                                        aria-pressed={chartKind === 'bar'}
                                        onClick={() => setChartKind('bar')}
                                        className={cn(
                                            'cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium',
                                            chartKind === 'bar'
                                                ? 'bg-[var(--sa-background)] text-[var(--sa-foreground)] shadow-xs'
                                                : 'text-[var(--sa-muted-foreground)]',
                                        )}
                                    >
                                        {ui.message('Bar chart')}
                                    </button>
                                </div>
                            </CardHeader>
                            <CardContent>
                                {trafficTotals && (
                                    <p className="sr-only">
                                        {ui.message('Traffic overview')}:{' '}
                                        {ui.message('Total requests')}{' '}
                                        {trafficTotals.total.toLocaleString()},{' '}
                                        {ui.message('Map views')}{' '}
                                        {trafficTotals.mapViews.toLocaleString()},{' '}
                                        {ui.message('Place views')}{' '}
                                        {trafficTotals.placeViews.toLocaleString()},{' '}
                                        {ui.message('Searches')}{' '}
                                        {trafficTotals.searches.toLocaleString()},{' '}
                                        {ui.message('Nearby queries')}{' '}
                                        {trafficTotals.nearbyQueries.toLocaleString()}.
                                    </p>
                                )}
                                <div className="h-72 w-full" aria-hidden="true">
                                    <ResponsiveContainer width="100%" height="100%">
                                        {chartKind === 'area' ? (
                                            <AreaChart
                                                data={stats.dailyTraffic}
                                                margin={{ top: 8, right: 8, left: -16, bottom: 0 }}
                                            >
                                                <CartesianGrid
                                                    strokeDasharray="3 3"
                                                    stroke="var(--sa-border)"
                                                    vertical={false}
                                                />
                                                <XAxis
                                                    dataKey="date"
                                                    tickFormatter={shortDate}
                                                    stroke="var(--sa-muted-foreground)"
                                                    fontSize={11}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <YAxis
                                                    allowDecimals={false}
                                                    stroke="var(--sa-muted-foreground)"
                                                    fontSize={11}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <Tooltip
                                                    contentStyle={{
                                                        backgroundColor: 'var(--sa-popover)',
                                                        borderColor: 'var(--sa-border)',
                                                        borderRadius: '0.5rem',
                                                        fontSize: '0.75rem',
                                                        color: 'var(--sa-popover-foreground)',
                                                    }}
                                                />
                                                <Legend wrapperStyle={{ fontSize: '0.75rem' }} />
                                                <Area
                                                    type="monotone"
                                                    dataKey="mapViews"
                                                    name={ui.message('Map views')}
                                                    stroke="var(--sa-chart-1)"
                                                    fill="var(--sa-chart-1)"
                                                    fillOpacity={0.18}
                                                    strokeWidth={2}
                                                />
                                                <Area
                                                    type="monotone"
                                                    dataKey="placeViews"
                                                    name={ui.message('Place views')}
                                                    stroke="var(--sa-chart-2)"
                                                    fill="var(--sa-chart-2)"
                                                    fillOpacity={0.16}
                                                    strokeWidth={2}
                                                />
                                                <Area
                                                    type="monotone"
                                                    dataKey="searches"
                                                    name={ui.message('Searches')}
                                                    stroke="var(--sa-chart-3)"
                                                    fill="var(--sa-chart-3)"
                                                    fillOpacity={0.14}
                                                    strokeWidth={2}
                                                />
                                                <Area
                                                    type="monotone"
                                                    dataKey="nearbyQueries"
                                                    name={ui.message('Nearby queries')}
                                                    stroke="var(--sa-chart-4)"
                                                    fill="var(--sa-chart-4)"
                                                    fillOpacity={0.14}
                                                    strokeWidth={2}
                                                />
                                            </AreaChart>
                                        ) : (
                                            <BarChart
                                                data={stats.dailyTraffic}
                                                margin={{ top: 8, right: 8, left: -16, bottom: 0 }}
                                            >
                                                <CartesianGrid
                                                    strokeDasharray="3 3"
                                                    stroke="var(--sa-border)"
                                                    vertical={false}
                                                />
                                                <XAxis
                                                    dataKey="date"
                                                    tickFormatter={shortDate}
                                                    stroke="var(--sa-muted-foreground)"
                                                    fontSize={11}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <YAxis
                                                    allowDecimals={false}
                                                    stroke="var(--sa-muted-foreground)"
                                                    fontSize={11}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <Tooltip
                                                    contentStyle={{
                                                        backgroundColor: 'var(--sa-popover)',
                                                        borderColor: 'var(--sa-border)',
                                                        borderRadius: '0.5rem',
                                                        fontSize: '0.75rem',
                                                        color: 'var(--sa-popover-foreground)',
                                                    }}
                                                />
                                                <Legend wrapperStyle={{ fontSize: '0.75rem' }} />
                                                <Bar
                                                    dataKey="mapViews"
                                                    stackId="views"
                                                    name={ui.message('Map views')}
                                                    fill="var(--sa-chart-1)"
                                                    radius={[0, 0, 0, 0]}
                                                />
                                                <Bar
                                                    dataKey="placeViews"
                                                    stackId="views"
                                                    name={ui.message('Place views')}
                                                    fill="var(--sa-chart-2)"
                                                />
                                                <Bar
                                                    dataKey="searches"
                                                    stackId="views"
                                                    name={ui.message('Searches')}
                                                    fill="var(--sa-chart-3)"
                                                />
                                                <Bar
                                                    dataKey="nearbyQueries"
                                                    stackId="views"
                                                    name={ui.message('Nearby queries')}
                                                    fill="var(--sa-chart-4)"
                                                    radius={[4, 4, 0, 0]}
                                                />
                                            </BarChart>
                                        )}
                                    </ResponsiveContainer>
                                </div>
                            </CardContent>
                        </Card>

                        <Card className="lg:col-span-3">
                            <CardHeader>
                                <CardTitle className="flex items-center gap-2 text-base">
                                    <BarChart3 className="h-4 w-4 text-[var(--sa-muted-foreground)]" />
                                    <span>{ui.message('Category distribution')}</span>
                                </CardTitle>
                                <CardDescription>
                                    {ui.message(
                                        'Approved active places grouped by primary facility category',
                                    )}
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                {stats.categoryBreakdown.length === 0 ? (
                                    <p className="py-6 text-center text-sm text-[var(--sa-muted-foreground)]">
                                        {ui.message('No items.')}
                                    </p>
                                ) : (
                                    <div className="space-y-3">
                                        {stats.categoryBreakdown.map((item) => {
                                            const meta = CATEGORY_META[item.category] ?? {
                                                labelKey: 'Other',
                                                color: '#64748b',
                                            }
                                            const pct =
                                                totalCategoryCount > 0
                                                    ? Math.round(
                                                          (item.count / totalCategoryCount) * 100,
                                                      )
                                                    : 0
                                            return (
                                                <div key={item.category} className="space-y-1.5">
                                                    <div className="flex items-center justify-between text-xs">
                                                        <span className="font-medium">
                                                            {ui.message(meta.labelKey)}
                                                        </span>
                                                        <span className="tabular-nums text-[var(--sa-muted-foreground)]">
                                                            {item.count.toLocaleString()} ({pct}%)
                                                        </span>
                                                    </div>
                                                    <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--sa-muted)]">
                                                        <div
                                                            className="h-full rounded-full transition-all"
                                                            style={{
                                                                width: `${pct}%`,
                                                                backgroundColor: meta.color,
                                                            }}
                                                        />
                                                    </div>
                                                </div>
                                            )
                                        })}
                                    </div>
                                )}

                                <div className="border-t border-[var(--sa-border)] pt-4">
                                    <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--sa-muted-foreground)]">
                                        <Activity className="h-3.5 w-3.5" />
                                        <span>
                                            {ui.message('Submissions & moderation activity')}
                                        </span>
                                    </div>
                                    {activityTotals && (
                                        <p className="sr-only">
                                            {ui.message('Submissions & moderation activity')}:{' '}
                                            {ui.message('New submissions')}{' '}
                                            {activityTotals.newMarkers.toLocaleString()},{' '}
                                            {ui.message('Approved')}{' '}
                                            {activityTotals.approved.toLocaleString()},{' '}
                                            {ui.message('Rejected')}{' '}
                                            {activityTotals.rejected.toLocaleString()}.
                                        </p>
                                    )}
                                    <div className="h-36 w-full" aria-hidden="true">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <BarChart
                                                data={stats.dailyActivity}
                                                margin={{ top: 4, right: 4, left: -24, bottom: 0 }}
                                            >
                                                <XAxis
                                                    dataKey="date"
                                                    tickFormatter={shortDate}
                                                    stroke="var(--sa-muted-foreground)"
                                                    fontSize={10}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <YAxis
                                                    allowDecimals={false}
                                                    stroke="var(--sa-muted-foreground)"
                                                    fontSize={10}
                                                    tickLine={false}
                                                    axisLine={false}
                                                />
                                                <Tooltip
                                                    contentStyle={{
                                                        backgroundColor: 'var(--sa-popover)',
                                                        borderColor: 'var(--sa-border)',
                                                        borderRadius: '0.5rem',
                                                        fontSize: '0.75rem',
                                                        color: 'var(--sa-popover-foreground)',
                                                    }}
                                                />
                                                <Bar
                                                    dataKey="newMarkers"
                                                    name={ui.message('New submissions')}
                                                    fill="var(--sa-chart-1)"
                                                    radius={[3, 3, 0, 0]}
                                                />
                                                <Bar
                                                    dataKey="approved"
                                                    name={ui.message('Approved')}
                                                    fill="var(--sa-chart-2)"
                                                    radius={[3, 3, 0, 0]}
                                                />
                                                <Bar
                                                    dataKey="rejected"
                                                    name={ui.message('Rejected')}
                                                    fill="var(--sa-chart-5)"
                                                    radius={[3, 3, 0, 0]}
                                                />
                                            </BarChart>
                                        </ResponsiveContainer>
                                    </div>
                                </div>
                            </CardContent>
                        </Card>
                    </div>
                </>
            )}
        </section>
    )
}
