import { Component, type ErrorInfo, type ReactNode } from 'react'

type Props = { children: ReactNode }
type State = { error: Error | null }

/** Keeps a render failure from showing a blank page. */
export class AppErrorBoundary extends Component<Props, State> {
    override state: State = { error: null }

    static getDerivedStateFromError(error: Error): State {
        return { error }
    }

    override componentDidCatch(error: Error, info: ErrorInfo): void {
        console.error('Application render error', error, info.componentStack)
    }

    override render(): ReactNode {
        const { error } = this.state
        if (!error) return this.props.children

        const zh = typeof document !== 'undefined' && document.documentElement.lang.startsWith('zh')
        return (
            <div
                role="alert"
                style={{ padding: 'var(--ui-gap)', fontFamily: 'var(--ui-font-body)' }}
            >
                <h1 style={{ fontFamily: 'var(--ui-font-heading)' }}>Lycoris</h1>
                <p>
                    {zh
                        ? '页面加载或渲染失败，请刷新页面重试。'
                        : 'Something went wrong loading this view. Please reload and try again.'}
                </p>
                <button
                    type="button"
                    onClick={() => window.location.reload()}
                    style={{
                        marginTop: '12px',
                        padding: '8px 16px',
                        borderRadius: '8px',
                        border: '1px solid var(--ui-brand)',
                        background: 'var(--ui-brand)',
                        color: 'var(--ui-on-brand, #ffffff)',
                        cursor: 'pointer',
                    }}
                >
                    {zh ? '刷新页面' : 'Reload'}
                </button>
            </div>
        )
    }
}
