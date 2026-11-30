import { Component } from 'react';

// Ловит ошибки отрисовки, чтобы сбой одного блока не превращал всё окно в чёрный экран.
export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[ui]', this.props.label || 'Ошибка интерфейса', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="glass rounded-2xl p-5 text-white">
        <h2 className="text-lg font-semibold">{this.props.label || 'Что-то пошло не так'}</h2>
        <p className="mt-1 break-words text-sm text-white/60">{String(this.state.error?.message || this.state.error)}</p>
        <button
          type="button"
          onClick={() => this.setState({ error: null })}
          className="mt-4 rounded-xl bg-white px-4 py-2.5 text-sm font-medium text-black transition hover:bg-white/90"
        >
          Повторить
        </button>
      </div>
    );
  }
}
