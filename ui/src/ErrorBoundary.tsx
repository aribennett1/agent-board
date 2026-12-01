import { Component, type ErrorInfo, type ReactNode } from "react";

// A bad card, notice or other item must never blank the whole board. Each boundary shows a short
// fallback and leaves the rest of the page up. The top-level wrap around the app is the last net.

type Props = { children: ReactNode; fallback?: ReactNode; name?: string };

type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(this.props.name ? `${this.props.name} failed` : "item failed", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback) return this.props.fallback;
    return (
      <div className="item-error" role="alert">
        This item could not be shown.
      </div>
    );
  }
}

export const AppErrorFallback = (
  <div className="app-error" role="alert">
    <p>The board hit a display error. Other items should still be reachable after a refresh; if this stays blank, the latest error is in the console.</p>
  </div>
);
