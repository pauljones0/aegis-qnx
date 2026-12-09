import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface PaneErrorBoundaryProps {
  paneName: string;
  children: ReactNode;
  className?: string;
}

interface PaneErrorBoundaryState {
  error: Error | null;
}

export class PaneErrorBoundary extends Component<PaneErrorBoundaryProps, PaneErrorBoundaryState> {
  state: PaneErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PaneErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[AegisQNX PaneErrorBoundary:${this.props.paneName}]`, error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        role="alert"
        className={`pane-error-fallback ${this.props.className ?? ''}`.trim()}
      >
        <div className="pane-error-card">
          <div className="pane-error-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <h2>{this.props.paneName} Fault Recovery</h2>
          </div>
          <p className="pane-error-msg mono">{error.message || 'Unexpected rendering error'}</p>
          <div className="pane-error-actions">
            <button type="button" className="pill-btn active-pill" onClick={this.handleReset}>
              <RotateCcw size={12} aria-hidden="true" />
              <span>Recover {this.props.paneName}</span>
            </button>
            <button type="button" className="pill-btn subtle" onClick={() => window.location.reload()}>
              <span>Reload Cockpit</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
