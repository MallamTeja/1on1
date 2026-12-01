/**
 * useDmSocket — live DM delivery for the messages page.
 *
 * Lives here, not in lib/messagesApi.ts: AppShell imports that file for the
 * nav badge, and anything it imports lands in the chunk EVERY signed-in page
 * loads. Keeping the socket.io-client import in the feature folder keeps the
 * ~45 kB client in the lazy chunks that actually open a socket.
 */
// Socket lifecycle + latest-handler ref.
import { useEffect, useRef, useState } from "react";
// The shared Socket.IO adapter (auth fn re-read on reconnect, one-shot refresh).
import { createRealtimeSocket } from "../../lib/meetingApi";
// The pushed row's shape.
import type { DirectMessage } from "../../lib/messagesApi";

/**
 * Live DM delivery for the lifetime of the calling component. Returns whether
 * the socket is connected RIGHT NOW, so the caller polls exactly when it is
 * not (prod today, until TLS; or any network blip). `onMessage` may change
 * between renders; the latest one is always called.
 */
export function useDmSocket(onMessage: (message: DirectMessage) => void): boolean {
  // Drives the caller's polling switch.
  const [connected, setConnected] = useState(false);
  // Latest handler without reconnecting the socket on every render.
  const handlerRef = useRef(onMessage);
  useEffect(() => { handlerRef.current = onMessage; }, [onMessage]);
  useEffect(() => {
    // One socket per mounted page.
    const socket = createRealtimeSocket();
    // Every (re)connect flips us live; the caller refetches on that edge.
    socket.onConnected(() => setConnected(true));
    // Any drop flips us back to polling.
    socket.on("disconnect", () => setConnected(false));
    socket.on("connect_error", () => setConnected(false));
    // The server pushes the stored row (persisted before it was emitted).
    socket.on("dm:message", (payload) => handlerRef.current(payload as DirectMessage));
    socket.connect();
    // Unmount: close the socket and stop its reconnect loop.
    return () => { socket.disconnect(); };
  }, []);
  return connected;
}
