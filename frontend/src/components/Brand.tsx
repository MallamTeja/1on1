// A Link, not an <a>: the wordmark is the site's "go home" affordance and must
// navigate client-side, or clicking the logo would trigger a full page reload
// and throw away the in-memory access token held in lib/api.ts.
import { Link } from "react-router-dom";

/**
 * The wordmark sets the whole system's thesis in four characters: two numerals
 * in the display face with the join set in mono, so the name reads as two
 * people either side of a connector.
 */
export function Brand({
  // `tone` selects a colour pairing rather than taking a colour, so a caller
  // cannot introduce an off-palette wordmark. "dark" is for the spruce auth
  // panel; "light" is for white page headers. Defaulted because the light
  // pairing is used in far more places than the dark one.
  tone = "light",
  // The destination is a prop, defaulted to "/", so the same mark can point at
  // a signed-in home later without a second component or a conditional here.
  to = "/",
}: {
  // A closed union, not `string`. Note the asymmetry it hides: index.css
  // defines `.brand--dark` but there is deliberately NO `.brand--light` rule —
  // the light wordmark IS the base `.brand` styling, and "light" only emits a
  // class that matches nothing. That is why the union must stay closed: widen
  // it to `string` and a typo produces the same silent no-op that "light"
  // legitimately produces, so nothing distinguishes a valid default from a
  // misspelling. Adding a `.brand--light` rule would break the symmetry the
  // other way, by giving the default tone two homes.
  tone?: "light" | "dark";
  to?: string;
}) {
  return (
    // Always emits BOTH a base class and a modifier, even for the default
    // tone whose modifier has no rule. The unconditional interpolation is
    // cheaper to read than a ternary that suppresses the no-op class, and it
    // keeps the DOM self-describing: `brand brand--light` in the inspector
    // tells you which tone was requested, where a bare `brand` would not.
    <Link className={`brand brand--${tone}`} to={to}>
      <svg
        className="brand__mark"
        // width/height are set as attributes AND the box is described by
        // viewBox below, so the mark has an intrinsic size for layout but still
        // scales cleanly if CSS overrides those dimensions.
        width="26"
        height="26"
        // The 32x32 user-space box is what every coordinate below is expressed
        // in. Changing it rescales the whole mark; changing width/height above
        // only resizes it.
        viewBox="0 0 32 32"
        // The adjacent text already reads "1on1", so announcing the glyph too
        // would make a screen reader say the brand name twice.
        aria-hidden="true"
        // aria-hidden alone does not stop an SVG being tab-focusable in older
        // IE/Edge; focusable="false" is what actually keeps it out of the tab
        // order, and omitting it leaves a dead stop before the first real link.
        focusable="false"
      >
        {/* The rounded plate. `currentColor` is the whole trick that makes one
          * SVG serve both tones: it inherits whatever text colour is in force —
          * the base `.brand` rule for light, `.brand--dark` for the spruce
          * panel — so the mark re-colours with its container and needs no
          * second asset and no fill prop.
          */}
        <rect width="32" height="32" rx="5" fill="currentColor" />
        {/* Two offset bars, not a glyph or an icon font: they are the same
          * stacked-slot motif the landing calendar is built from, so the logo
          * is literally a small instance of the product's own grid. The
          * offsets (x=6 high, x=13 low) are what make them read as two
          * participants rather than one block.
          */}
        <rect x="6" y="8" width="13" height="6" rx="1.5" fill="#f1f4f2" />
        <rect x="13" y="18" width="13" height="6" rx="1.5" fill="#8fd3c1" />
      </svg>
      {/* The join is its own <span> so the stylesheet can set it in the mono
        * face at a smaller size while the numerals stay in the display face.
        * Doing it with one text node and letter-spacing cannot change the
        * typeface mid-word, which is the entire point of the wordmark.
        */}
      <span className="brand__word">
        1<span className="brand__join">on</span>1
      </span>
    </Link>
  );
}
