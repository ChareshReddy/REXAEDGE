import { useEffect, useRef } from 'react';

/**
 * Tells the parent (App) whether this screen is running something in SAP, so App can keep the
 * screen alive while the user is on another page (see App.jsx keep-alive). Reports only changes.
 */
export default function useReportBusy(busy, onBusyChange) {
  const callbackRef = useRef(onBusyChange);
  callbackRef.current = onBusyChange;
  const isBusy = Boolean(busy);

  useEffect(() => {
    callbackRef.current?.(isBusy);
  }, [isBusy]);
}
