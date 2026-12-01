// useRef/useEffect for binding a MediaStream to <video>; the rest is page state.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";
// Link for the "back" escape hatch; useNavigate for Leave; useParams for the id.
import { Link, useNavigate, useParams } from "react-router-dom";
// Same shell as every signed-in page, so nav stays reachable mid-call.
import { AppShell } from "../../components/AppShell";
// The signed-in user's id picks our peer topic and labels "You".
import { useAuth } from "../../lib/auth";
// ApiError's status separates "not your meeting" from "server trouble".
import { ApiError } from "../../lib/api";
// Participants call + roster type live in lib/meetingApi in 1on1.
import { fetchMeetingParticipants } from "../../lib/meetingApi";
// Shared loading/failed/ready state for the roster fetch.
import { useResource } from "../../lib/useResource";
// Avatar initials, shared with the rest of the app (lib/usersApi in 1on1).
import { initialsOf } from "../../lib/usersApi";
// The roster row type, for the id → name map.
import type { MeetingParticipant } from "../../lib/meetingApi";
// All realtime state lives in the hook; this file only renders it.
import { useMeetingRoom, type MediaIssue, type RemotePeer } from "./useMeetingRoom";
// Feature-scoped styles, `mr-` prefix.
import "./meetingRoom.css";

// Same breakpoint as the drawer rules in meetingRoom.css (the shared W2 768 line).
const PHONE_QUERY = "(max-width: 767.98px)";

/**
 * Meeting room — Phase 2 of docs/architecture/06-realtime-implementation-plan.md:
 * a WebRTC mesh (video grid + mic/camera/screen-share/leave), plus the
 * Phase 1 participant list, chat and typing indicator.
 */

// Copy per media problem. Each says what happened AND what the user can do,
// because "camera error" alone strands people.
const MEDIA_ISSUE_COPY: Record<Exclude<MediaIssue, null>, string> = {
  // Most common: the user clicked "Block", or the site is blocked in settings.
  denied:
    "Camera and microphone are blocked, so others can't see or hear you. Allow access in your browser's site settings, then try again.",
  // Camera blocked but mic allowed: we fell back to audio-only.
  "camera-denied":
    "Camera access is blocked, so you've joined with audio only. Allow the camera in your browser's site settings, then try again.",
  // Desktop without a webcam and mic, or both unplugged.
  "no-devices": "No camera or microphone found. You can still see and hear others.",
  // Partial success worth stating, so a black self-view isn't a mystery.
  "no-camera": "No camera found — you've joined with audio only.",
  // Partial success the other way round.
  "no-mic": "No microphone found — others can see you but can't hear you.",
  // Zoom/Teams or another tab holding the device.
  busy: "Your camera or microphone is in use by another app. Close it, then try again.",
  // Plain-http deploys: no retry can fix this, so no button is offered.
  insecure: "Camera and microphone need a secure (HTTPS) connection.",
  // Anything unclassified.
  failed: "Couldn't start your camera or microphone.",
};

// Only these can change on a retry without leaving the page. camera-denied
// is safe to retry: acquireMedia drops the duplicate mic track it re-acquires.
const RETRYABLE_ISSUES = new Set<MediaIssue>(["denied", "camera-denied", "no-devices", "busy", "failed"]);

// Tile overlay text per connection state; absent states show no overlay.
const CONNECTION_COPY: Partial<Record<RTCPeerConnectionState, string>> = {
  // Before the first offer/answer round finishes.
  new: "Connecting…",
  // ICE/DTLS in progress.
  connecting: "Connecting…",
  // Transient network blip; ICE may recover on its own.
  disconnected: "Reconnecting…",
  // Terminal — explained in the room-level alert (no TURN relay).
  failed: "Connection failed",
};

/**
 * Chat and typing broadcast on the same `/topic/meeting/{meetingId}` topic
 * as the roster events; the hook now does the dispatching (the old
 * isTypingEvent check here would have rendered roster events as chat).
 */

/** One video tile. Binds a MediaStream via a ref because `srcObject` has no JSX attribute. */
function VideoTile({
  stream,
  label,
  muted,
  mirrored,
  status,
}: {
  stream: MediaStream | null;
  label: string;
  muted: boolean;
  mirrored: boolean;
  status: string | null;
}) {
  // The DOM element we hand the stream to.
  const videoRef = useRef<HTMLVideoElement>(null);
  // Re-bind whenever the stream object changes (camera ↔ screen, first track).
  useEffect(() => {
    // Ref is set after mount; null only if unmounted.
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);
  return (
    // figure/figcaption: the label is the video's accessible caption.
    <figure className="mr-tile">
      {/* playsInline stops iOS from forcing fullscreen; muted on the self-view prevents echo. */}
      <video
        ref={videoRef}
        className={mirrored ? "mr-tile__video mr-tile__video--mirrored" : "mr-tile__video"}
        autoPlay
        playsInline
        muted={muted}
      />
      {/* Overlay instead of an empty black box: tells the user why there's no picture. */}
      {status ? <p className="mr-tile__status">{status}</p> : null}
      <figcaption className="mr-tile__label">{label}</figcaption>
    </figure>
  );
}

/** A labelled toggle; aria-pressed carries state so the name can stay constant. */
function ControlButton({
  pressed,
  disabled,
  onClick,
  children,
}: {
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    // Native button: keyboard + focus for free. aria-pressed omitted for plain actions (Leave).
    <button
      type="button"
      className="ui-btn ui-btn--ghost ui-btn--sm mr-control"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export default function MeetingRoom() {
  // The room id comes only from the URL — no booking flow creates meetings yet.
  const { meetingId } = useParams<{ meetingId: string }>();
  // Our id: labels "You" and is passed to the hook for our peer topic.
  const { user } = useAuth();
  // Leave navigates away; unmounting runs the hook's teardown.
  const navigate = useNavigate();

  // Memoised so useResource doesn't refetch every render.
  const loadParticipants = useCallback(() => {
    // A bare /meeting/ route has no id; fail into the error UI, not a crash.
    if (!meetingId) return Promise.reject(new Error("No meeting id in the URL."));
    // Authorized roster — also our membership proof before opening a socket.
    return fetchMeetingParticipants(meetingId);
  }, [meetingId]);
  // reload drives the "Try again" button on a non-auth failure.
  const { status, data, error, reload } = useResource(loadParticipants);

  // id → participant, so chat and tiles can show names in O(1).
  const participantsById = useMemo(() => {
    // Rebuilt only when the roster changes.
    const map = new Map<string, MeetingParticipant>();
    // data is undefined while loading.
    for (const participant of data ?? []) map.set(participant.userId, participant);
    // Handed to nameFor below.
    return map;
  }, [data]);

  // Gate: no socket until the roster fetch proves membership. Otherwise a
  // stranger's SUBSCRIBE is rejected and stompjs retries it every 5 s.
  const room = useMeetingRoom(status === "ready" ? meetingId : undefined, user?.id);
  // The composer's text; page-local since only this textarea uses it.
  const [draft, setDraft] = useState("");
  // The user asked for the phone chat drawer (toggle pressed, not yet closed).
  const [chatOpen, setChatOpen] = useState(false);
  // Mirrors the CSS phone breakpoint, so drawer logic (inert, focus trap, dialog
  // role) only runs where the drawer exists; at ≥768 chat is inline.
  const [isPhone, setIsPhone] = useState(() => window.matchMedia(PHONE_QUERY).matches);
  // Newest message id on screen when the drawer last closed. An id, not a count:
  // the hook clears messages on a roster reload, and a stale count would then
  // hide the badge until the new total caught up with the old one.
  const [seenLastId, setSeenLastId] = useState<(typeof room.messages)[number]["id"] | null>(null);
  // The sheet (tabIndex -1), focused on open. Not the composer: focusing a
  // textarea on a phone opens the keyboard over the messages the badge pointed at.
  const chatRef = useRef<HTMLElement>(null);
  // Focus goes back here on close, so keyboard users land where they started.
  const chatToggleRef = useRef<HTMLButtonElement>(null);
  // Open only where a drawer exists; everything below keys off this, not chatOpen.
  const drawerOpen = isPhone && chatOpen;
  // Last value of drawerOpen, so focus returns to the toggle on a real close, never on mount.
  const wasDrawerOpen = useRef(false);

  // Follow the breakpoint. Rotating a phone to landscape (≥768) closes the
  // drawer, so the focus trap and inert never linger over an inline chat.
  useEffect(() => {
    // Same query string as the CSS, so JS and layout agree.
    const query = window.matchMedia(PHONE_QUERY);
    /** Syncs isPhone and drops the drawer when leaving phone widths. */
    function handleChange(event: MediaQueryListEvent) {
      // State from an external event: the allowed kind of effect-driven update.
      setIsPhone(event.matches);
      // Wider than a phone: chat is inline again, nothing to keep open.
      if (!event.matches) setChatOpen(false);
    }
    // Fires only when the match flips, not on every resize pixel.
    query.addEventListener("change", handleChange);
    // No listener after unmount.
    return () => query.removeEventListener("change", handleChange);
  }, []);

  /** Closes the phone chat drawer and marks what was on screen as seen. */
  const closeChat = useCallback(() => {
    // CSS slides the drawer away; inert lifts from the call on the next render.
    setChatOpen(false);
    // Recorded in the close event, not synced in an effect, so there's no extra render.
    setSeenLastId(room.messages.at(-1)?.id ?? null);
  }, [room.messages]);

  // Focus in on open, back to the toggle on close. An effect, not inline in
  // closeChat: the toggle sits in the inert call section until the close renders.
  useEffect(() => {
    // Open: the sheet itself takes focus (and screen readers announce the dialog).
    if (drawerOpen) chatRef.current?.focus();
    // Closed after being open: back where the user started.
    else if (wasDrawerOpen.current) chatToggleRef.current?.focus();
    // Remember for the next change.
    wasDrawerOpen.current = drawerOpen;
  }, [drawerOpen]);

  // While open: Escape closes, and Tab cycles inside the sheet. The sheet covers
  // the toolbar and bottom nav, so Tab escaping it would land on hidden controls
  // ("Leave call" among them). Re-binds when closeChat changes (each message): cheap.
  useEffect(() => {
    // No listener while closed, so Tab and Escape keep their normal meaning.
    if (!drawerOpen) return;
    /** Escape to close; Tab and Shift+Tab wrap within the sheet. */
    function handleKey(event: KeyboardEvent) {
      // isComposing: an Escape that cancels IME input must not also close the sheet.
      if (event.key === "Escape" && !event.isComposing) {
        // Same path as the Close button and the scrim.
        closeChat();
        // Escape handled; nothing else to do.
        return;
      }
      // Every other key except Tab belongs to the composer.
      if (event.key !== "Tab") return;
      // Read at keypress time: the Send button enables and disables as you type.
      const sheet = chatRef.current;
      // Unmounted between render and keypress: nothing to trap.
      if (!sheet) return;
      // Everything inside the sheet that Tab can actually reach right now.
      const focusables = sheet.querySelectorAll<HTMLElement>("button:not(:disabled), textarea, [href]");
      // Close is always there, so this guards a markup change rather than a real case.
      if (focusables.length === 0) return;
      // Wrap targets.
      const first = focusables[0];
      // The other wrap target.
      const last = focusables[focusables.length - 1];
      // Where focus is now (the sheet itself right after opening).
      const active = document.activeElement;
      // Shift+Tab off the first control (or off the sheet) wraps to the last one.
      if (event.shiftKey && (active === first || active === sheet)) {
        // Stop the browser moving focus behind the sheet.
        event.preventDefault();
        // Wrap to the end.
        last.focus();
      } else if (!event.shiftKey && active === last) {
        // Stop the browser moving focus behind the sheet.
        event.preventDefault();
        // Wrap to the start.
        first.focus();
      } else if (!sheet.contains(active)) {
        // Focus somehow escaped (e.g. a click on the header): pull it back in.
        event.preventDefault();
        // Re-enter at the start.
        first.focus();
      }
    }
    // Document-level, so it sees keys wherever focus currently is.
    document.addEventListener("keydown", handleKey);
    // Removed on close/unmount so the listener never outlives the drawer.
    return () => document.removeEventListener("keydown", handleKey);
  }, [drawerOpen, closeChat]);

  /** Keeps the draft and tells others when we start/stop typing. */
  function handleDraftChange(event: ChangeEvent<HTMLTextAreaElement>) {
    // Read once; used twice.
    const value = event.target.value;
    // Controlled textarea.
    setDraft(value);
    // The hook only sends when the boolean flips, so this is cheap per keystroke.
    room.reportTyping(value.trim().length > 0);
  }

  /** Sends the trimmed draft and clears our typing indicator. */
  function handleSend(event: FormEvent) {
    // A real form submit would reload the page.
    event.preventDefault();
    // Whitespace-only messages are noise.
    const text = draft.trim();
    // Nothing to send.
    if (!text) return;
    // Over the shared socket; the server stamps sender and time.
    room.sendChat(text);
    // Ready for the next message.
    setDraft("");
    // Sending ends "typing…".
    room.reportTyping(false);
  }

  // Shared by chat bubbles, tiles and the typing line.
  const nameFor = useCallback(
    (userId: string): string => {
      // Second person reads naturally in our own UI.
      if (userId === user?.id) return "You";
      // Everyone in the call is an authorized participant, so the roster has them.
      return participantsById.get(userId)?.fullName ?? "Someone";
    },
    [participantsById, user?.id],
  );

  // Our own typing echo would read as "You are typing…".
  const typingOthers = [...room.typingUserIds].filter((id) => id !== user?.id);
  // Ids of people we're currently connected (or connecting) to, for the roster badge.
  const inCallIds = new Set(room.remotes.map((remote) => remote.userId));
  // Any failure triggers the TURN explanation once, not per tile.
  const failedPeers = room.remotes.filter((remote) => remote.connectionState === "failed");
  // Self-view plus one tile per remote; the CSS picks columns and rows from it.
  const tileCount = 1 + room.remotes.length;
  // Position of the last message seen; -1 when none was seen or the list was reset.
  const seenIndex = seenLastId === null ? -1 : room.messages.findIndex((message) => message.id === seenLastId);
  // Open drawer = everything is on screen, so nothing is unread; otherwise count what came after.
  const unreadChat = drawerOpen ? 0 : room.messages.length - (seenIndex + 1);

  // 400 = malformed UUID in the URL; 403/404 = no access or no such meeting.
  // The backend deliberately won't say which, so neither do we.
  const notAuthorized =
    (status === "failed" &&
      error instanceof ApiError &&
      (error.status === 400 || error.status === 403 || error.status === 404)) ||
    room.joinDenied;
  // Server or network trouble: worth a retry.
  const otherError = status === "failed" && !notAuthorized;

  /** What the self-view overlay says, if anything. */
  function selfStatus(): string | null {
    // Screen preview always has frames.
    if (room.sharing) return null;
    // Still waiting on the permission prompt.
    if (room.mediaPending) return "Starting camera…";
    // Nothing to show — the notice above explains why.
    if (!room.hasVideo) return "No camera";
    // Explains the black frame we're sending.
    if (room.cameraOff) return "Camera off";
    // Live camera: no overlay.
    return null;
  }

  /** Overlay text for a remote tile. */
  function remoteStatus(remote: RemotePeer): string | null {
    // Connection problems outrank "waiting for video".
    const connection = CONNECTION_COPY[remote.connectionState];
    // Show the connection state while it's not connected.
    if (connection) return connection;
    // Connected but they're sending nothing (no camera/mic, or still negotiating).
    if (!remote.stream) return "No video";
    // Live: no overlay.
    return null;
  }

  return (
    <AppShell>
      <main className="mr-main">
        <div className="mr-head">
          <h1 className="mr-title">Meeting room</h1>
          {/* The raw id is the only identifier a meeting has today. */}
          <p className="ui-label">{meetingId}</p>
        </div>

        {/* Roster fetch in flight. */}
        {status === "loading" ? <p className="ui-label">Loading participants…</p> : null}

        {/* Unknown id or not a participant: explain, and give a way out. */}
        {notAuthorized ? (
          <div className="mr-empty">
            <p className="mr-empty__title">Meeting not found</p>
            <p className="mr-empty__body">
              Either this meeting doesn't exist, or you're not one of its
              participants. Check the link you were sent.
            </p>
            <Link to="/sessions" className="ui-btn ui-btn--ghost ui-btn--sm">
              Back to sessions
            </Link>
          </div>
        ) : null}

        {/* Server/network failure: retry in place, or leave. */}
        {otherError ? (
          <div className="mr-empty">
            <p className="mr-empty__title">Couldn't load this meeting</p>
            <p className="mr-empty__body">
              {error instanceof Error ? error.message : "Something went wrong."}
            </p>
            <div className="mr-empty__actions">
              <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
                Try again
              </button>
              <Link to="/sessions" className="ui-btn ui-btn--ghost ui-btn--sm">
                Back to sessions
              </Link>
            </div>
          </div>
        ) : null}

        {status === "ready" && !notAuthorized ? (
          <>
            {/* inert while the phone drawer is open: the sheet covers this, so
                nothing in it may take focus or be read out behind the sheet. */}
            <section className="mr-call" aria-label="Video call" inert={drawerOpen}>
              {/* role=status: announced politely, it's information, not an emergency. */}
              {room.mediaIssue ? (
                <div className="ui-notice mr-notice" role="status">
                  <span>{MEDIA_ISSUE_COPY[room.mediaIssue]}</span>
                  {RETRYABLE_ISSUES.has(room.mediaIssue) ? (
                    <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={room.retryMedia}>
                      Try again
                    </button>
                  ) : null}
                </div>
              ) : null}

              {/* docs/decisions.md (TURN): a failed connection must read as a
                  network limitation, distinguishable from a generic error. */}
              {failedPeers.length > 0 ? (
                <div className="mr-alert" role="alert">
                  <p className="mr-alert__title">
                    Couldn't connect to {failedPeers.map((remote) => nameFor(remote.userId)).join(", ")}
                  </p>
                  <p className="mr-alert__body">
                    Calls here connect browsers directly, and there is no relay
                    (TURN) server yet. That means a call can't get through some
                    corporate firewalls or strict home and mobile networks. Chat
                    still works. Try a different network, such as a phone hotspot,
                    then leave and rejoin.
                  </p>
                </div>
              ) : null}

              {/* data-count drives a per-count layout in CSS (1 to 6 tiles); past 6
                  the CSS falls back to auto-fit, since a fixed grid stops helping. */}
              <div className="mr-grid" data-count={tileCount <= 6 ? tileCount : "many"}>
                {/* Self-view: muted (no echo), mirrored camera like a mirror, unmirrored screen. */}
                <VideoTile
                  stream={room.screenStream ?? room.localStream}
                  label={room.sharing ? "You (sharing screen)" : "You"}
                  muted
                  mirrored={!room.sharing}
                  status={selfStatus()}
                />
                {room.remotes.map((remote) => (
                  // Remote audio plays through the tile's <video>, so it must not be muted.
                  <VideoTile
                    key={remote.userId}
                    stream={remote.stream}
                    label={nameFor(remote.userId)}
                    muted={false}
                    mirrored={false}
                    status={remoteStatus(remote)}
                  />
                ))}
              </div>

              {/* Empty state for the first person in: otherwise the lone tile looks broken. */}
              {room.remotes.length === 0 ? (
                <p className="mr-waiting">Waiting for others to join…</p>
              ) : null}

              {/* role=toolbar groups the controls for assistive tech. */}
              <div className="mr-controls" role="toolbar" aria-label="Call controls">
                <ControlButton pressed={room.micMuted} disabled={!room.hasAudio} onClick={room.toggleMic}>
                  Mute
                </ControlButton>
                <ControlButton pressed={room.cameraOff} disabled={!room.hasVideo} onClick={room.toggleCamera}>
                  Stop video
                </ControlButton>
                <ControlButton
                  pressed={room.sharing}
                  disabled={!room.canShareScreen}
                  onClick={() => void room.toggleScreenShare()}
                >
                  Share screen
                </ControlButton>
                {/* Shown under 768px only (CSS): chat is a drawer there, so the bar
                    needs a way to open it. aria-expanded tells AT whether it's open. */}
                <button
                  ref={chatToggleRef}
                  type="button"
                  className="ui-btn ui-btn--ghost ui-btn--sm mr-control mr-chat-toggle"
                  aria-expanded={drawerOpen}
                  aria-controls="mr-chat"
                  onClick={() => (drawerOpen ? closeChat() : setChatOpen(true))}
                >
                  Chat
                  {/* Messages since the drawer last closed; hidden text makes it read "Chat 3 new". */}
                  {unreadChat > 0 ? (
                    <span className="mr-chat-toggle__count">
                      {unreadChat}
                      <span className="ui-visually-hidden"> new</span>
                    </span>
                  ) : null}
                </button>
                {/* The drawer is visibility:hidden while closed, so its role=log can't
                    speak; this polite line announces new chat on phones instead. */}
                <p className="ui-visually-hidden" aria-live="polite">
                  {isPhone && !drawerOpen && unreadChat > 0
                    ? `${unreadChat} new chat ${unreadChat === 1 ? "message" : "messages"}`
                    : ""}
                </p>
                {/* Navigating unmounts the room; the hook's cleanup sends `leave`,
                    closes every peer and stops every track. One teardown path. */}
                <button type="button" className="ui-btn ui-btn--sm mr-control mr-control--leave" onClick={() => navigate("/sessions")}>
                  Leave call
                </button>
              </div>
            </section>

            <div className="mr-layout">
              {/* inert under the open drawer, same reason as the call section. */}
              <aside className="mr-participants" inert={drawerOpen}>
                <h2 className="mr-panel-title">Participants ({data?.length ?? 0})</h2>
                <ul className="mr-participant-list">
                  {(data ?? []).map((participant) => (
                    <li key={participant.userId} className="mr-participant">
                      <span className="mr-avatar" aria-hidden="true">
                        {initialsOf(participant.fullName)}
                      </span>
                      <span>
                        {participant.fullName}
                        {participant.userId === user?.id ? " (you)" : ""}
                        {/* The authorized roster ≠ who's here; this marks who is. */}
                        {inCallIds.has(participant.userId) ? (
                          <span className="mr-participant__badge"> · in call</span>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              </aside>

              {/* id: the toggle's aria-controls target. The --open class only matters
                  under 768px, where the CSS turns this section into a drawer. */}
              {/* Open on a phone it is a modal sheet, so it says so (role=dialog,
                  aria-modal); inline it is a named region. tabIndex -1: focus target on open. */}
              <section
                id="mr-chat"
                ref={chatRef}
                tabIndex={-1}
                className={drawerOpen ? "mr-chat mr-chat--open" : "mr-chat"}
                role={drawerOpen ? "dialog" : undefined}
                aria-modal={drawerOpen || undefined}
                aria-labelledby="mr-chat-title"
              >
                {/* Title and the drawer's Close button share one row. */}
                <div className="mr-chat__head">
                  {/* id: the section's accessible name in both modes. */}
                  <h2 id="mr-chat-title" className="mr-panel-title">Chat</h2>
                  {/* Drawer-only (CSS): inline chat at ≥768px has nothing to close. */}
                  <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm mr-chat__close" onClick={closeChat}>
                    Close
                  </button>
                </div>
                {/* role=log: assistive tech announces new messages politely as they arrive. */}
                <ul className="mr-messages" role="log">
                  {room.messages.length === 0 ? (
                    <li className="mr-messages__empty">No messages yet.</li>
                  ) : null}
                  {room.messages.map((message) => (
                    <li key={message.id} className="mr-message">
                      <span className="mr-message__sender">{nameFor(message.senderId)}</span>
                      <span className="mr-message__text">{message.text}</span>
                    </li>
                  ))}
                </ul>

                <p className="mr-typing" aria-live="polite">
                  {typingOthers.length > 0
                    ? `${typingOthers.map(nameFor).join(", ")} ${
                        typingOthers.length === 1 ? "is" : "are"
                      } typing…`
                    : " "}
                </p>

                <form className="mr-composer" onSubmit={handleSend}>
                  {/* aria-label: the placeholder alone isn't an accessible name. */}
                  <textarea
                    className="mr-composer__input"
                    aria-label="Message the room"
                    value={draft}
                    onChange={handleDraftChange}
                    placeholder="Message the room…"
                    rows={2}
                    onKeyDown={(event) => {
                      // Enter sends, Shift+Enter keeps a newline — chat convention.
                      if (event.key === "Enter" && !event.shiftKey) {
                        // Stop the newline from landing in the draft.
                        event.preventDefault();
                        // Same path as clicking Send.
                        handleSend(event);
                      }
                    }}
                  />
                  <button type="submit" className="ui-btn ui-btn--sm" disabled={!draft.trim()}>
                    Send
                  </button>
                </form>
              </section>
              {/* Tap outside the drawer to close it. Pointer-only by design: keyboard
                  users have Escape and the Close button, so it stays out of the a11y tree. */}
              <div className={drawerOpen ? "mr-scrim mr-scrim--on" : "mr-scrim"} aria-hidden="true" onClick={closeChat} />
            </div>
          </>
        ) : null}
      </main>
    </AppShell>
  );
}
