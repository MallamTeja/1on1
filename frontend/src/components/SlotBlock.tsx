// `import type` rather than a value import: ReactNode is erased at compile time,
// so this form guarantees the line leaves no runtime require behind.
import type { ReactNode } from "react";

// Exported because callers pass it around (Landing builds arrays of slot data).
// Naming the union rather than inlining it means adding a fifth appearance is
// one edit here, and every call site that cannot handle it fails to typecheck.
export type SlotVariant = "default" | "pending" | "muted" | "dark";

/**
 * A slot block: one bounded piece of time. This is the repeated element the
 * whole product is built from — an availability window on the landing page, a
 * booked session on the dashboard, an offering on a profile.
 */
export function SlotBlock({
  // time and duration are pre-formatted strings, not a Date and a number of
  // minutes. Formatting is the caller's job because the same slot renders as
  // "09:00"/"30m" in the compact week grid and would want a locale-aware,
  // timezone-aware label elsewhere — doing it here would bake one choice in and
  // drag a date library into a presentational component.
  time,
  duration,
  title,
  meta,
  variant = "default",
  badge,
  trailing,
}: {
  time: string;
  duration: string;
  title: string;
  // Optional, because the landing page's decorative slots have no second line
  // and an empty <span> would still occupy its line-height.
  meta?: string;
  variant?: SlotVariant;
  /** Sits under the meta line — the right choice in a narrow column. */
  badge?: ReactNode;
  /** Sits beside the body — only where the block has room to spare. */
  trailing?: ReactNode;
}) {
  // "default" maps to NO modifier class rather than to `ui-slot--default`, so
  // the base rule carries the default appearance and there is only one place a
  // slot's neutral styling is defined. The leading space matters: it is what
  // separates the two class names in the template below.
  const modifier = variant === "default" ? "" : ` ui-slot--${variant}`;
  return (
    <div className={`ui-slot${modifier}`}>
      {/* The edge holds the time column. It is a separate element from the body
        * so the stylesheet can give it a fixed width and keep every slot's
        * title starting at the same x-offset down a column — ragged title
        * starts were the thing that made the donor's first pass look untidy.
        */}
      <div className="ui-slot__edge">
        <span className="ui-slot__time">{time}</span>
        <span className="ui-slot__dur">{duration}</span>
      </div>
      <div className="ui-slot__body">
        <span className="ui-slot__title">{title}</span>
        {/* Ternaries returning null, not `&&`. With `&&` a falsy-but-renderable
          * value (an empty string, or a 0 if one of these ever becomes a
          * number) would be emitted into the DOM as text; `? :` with an
          * explicit null cannot.
          */}
        {meta ? <span className="ui-slot__meta">{meta}</span> : null}
        {badge ? <div className="ui-slot__badge">{badge}</div> : null}
      </div>
      {/* Rendered outside __body so it becomes a sibling flex item and sits
        * beside the text rather than after it in the text flow.
        */}
      {trailing ? <div className="ui-slot__trailing">{trailing}</div> : null}
    </div>
  );
}
