import { createContext, useCallback, useContext, useRef, useState } from 'react';

const ToastCtx = createContext(() => {});
/** One notice at a time: a new one replaces the old, and repeating the same text just keeps it up a little longer. */
export function ToastProvider({ children }) {
  const [item, setItem] = useState(null);
  const timer = useRef(null);
  const toast = useCallback((text, kind = 'info') => {
    setItem((cur) => (cur && cur.text === text && cur.kind === kind ? cur : { id: Math.random(), text, kind }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setItem(null), 3500);
  }, []);
  return (
    <ToastCtx.Provider value={toast}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {item && <div key={item.id} className={`toast toast-${item.kind}`}>{item.text}</div>}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);
