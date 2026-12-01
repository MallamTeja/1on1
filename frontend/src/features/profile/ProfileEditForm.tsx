// Local form state, plus a ref to focus the first field when the form opens.
import { useEffect, useRef, useState } from "react";
// Error classes let the message say *why* a save failed (server vs offline).
import { ApiError, NetworkError } from "../../lib/api";
// The profile being edited, and the shape PATCH answers with.
// usersApi, not lib/types: 1on1 keeps profile types out of the auth types file.
import type { ProfileResponse } from "../../lib/usersApi";
// The one write this form makes.
import { updateOwnProfile } from "./api";
// Request shapes, so the diff below is type-checked against the Java record.
// SkillUpsert is not imported: skills editing is out until the skill tables exist.
import type { ProfileUpdateRequest } from "./types";

/**
 * Inline editor for the signed-in user's own profile (PATCH /api/users/me).
 *
 * Validation is the browser's own (required / maxLength / type=url / pattern):
 * the limits mirror ProfileUpdateRequest's @Size annotations, and native
 * constraint validation gives focus-on-error and screen-reader messages for
 * free — no hand-rolled validator to keep in sync.
 */
export function ProfileEditForm({
  profile,
  onSaved,
  onCancel,
}: {
  // Source of the initial values and the baseline the diff compares against.
  profile: ProfileResponse;
  // Receives the server's updated profile so the page re-renders from truth.
  onSaved: (updated: ProfileResponse) => void;
  // Closes the editor without saving.
  onCancel: () => void;
}) {
  // Text inputs hold "" rather than null so they stay controlled.
  const [fullName, setFullName] = useState(profile.fullName);
  const [headline, setHeadline] = useState(profile.headline ?? "");
  const [bio, setBio] = useState(profile.bio ?? "");
  const [location, setLocation] = useState(profile.location ?? "");
  const [timezone, setTimezone] = useState(profile.timezone ?? "");
  const [avatarUrl, setAvatarUrl] = useState(profile.avatarUrl ?? "");
  // The provider switch is what makes the offerings manager meaningful.
  const [isProvider, setIsProvider] = useState(profile.isProvider);
  // No skills state: skill + user_skill tables are not in 1on1 yet, and the
  // server answers 400 "skills cannot be edited yet." to a skills key.
  // Blocks double submits and greys the buttons while the PATCH is out.
  const [pending, setPending] = useState(false);
  // The server's (or network's) explanation when a save fails.
  const [error, setError] = useState<string | null>(null);
  // Focus moves into the form on open so keyboard users land where they edit.
  const firstFieldRef = useRef<HTMLInputElement>(null);

  // Runs once on open; the form is mounted only while editing.
  useEffect(() => {
    firstFieldRef.current?.focus();
  }, []);

  /**
   * Builds the smallest PATCH body: only fields that differ from what loaded.
   * Sending unchanged values would be harmless for scalars, but a minimal
   * body makes the request readable in DevTools and can't clobber anything
   * edited concurrently in another tab.
   */
  function buildChanges(): ProfileUpdateRequest {
    // Accumulates only the edited fields.
    const changes: ProfileUpdateRequest = {};
    // Trimmed so stray spaces don't count as an edit or get stored.
    if (fullName.trim() !== profile.fullName) changes.fullName = fullName.trim();
    // `?? ""` because a null field and an empty input mean the same thing;
    // sending "" is the documented way to blank a field.
    if (headline.trim() !== (profile.headline ?? "")) changes.headline = headline.trim();
    // Bio keeps inner newlines (paragraphs render from them), trims the ends.
    if (bio.trim() !== (profile.bio ?? "")) changes.bio = bio.trim();
    if (location.trim() !== (profile.location ?? "")) changes.location = location.trim();
    // Timezone can't be blanked: ProfileService ignores a blank value
    // (ProfileService.java:158), so "" would be a silent no-op. Only a
    // non-blank change is sent; the input is also `required`.
    if (timezone.trim() && timezone.trim() !== profile.timezone) changes.timezone = timezone.trim();
    if (avatarUrl.trim() !== (profile.avatarUrl ?? "")) changes.avatarUrl = avatarUrl.trim();
    // Booleans compare directly.
    if (isProvider !== profile.isProvider) changes.isProvider = isProvider;

    // The donor diffed a comma-separated skills line here; removed with the
    // skills field (see the state comment above).
    // The finished minimal body.
    return changes;
  }

  // Native validation has already passed when this runs (no `noValidate`).
  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    // A form submit would otherwise reload the page.
    event.preventDefault();
    // Ignore Enter-key repeats while a save is in flight.
    if (pending) return;
    // Compute the diff once; it is both the "anything to do?" test and the body.
    const changes = buildChanges();
    // Nothing edited: closing is the honest outcome, a request would be noise.
    if (Object.keys(changes).length === 0) {
      onCancel();
      return;
    }
    // Clear a previous failure so a stale message doesn't sit beside a new attempt.
    setError(null);
    setPending(true);
    try {
      // The response is the whole updated profile — hand it up to re-render.
      onSaved(await updateOwnProfile(changes));
    } catch (problem) {
      // Distinguish offline from a server refusal so the user knows whether retrying helps.
      setError(
        problem instanceof NetworkError
          ? "1on1 couldn't be reached. Your changes weren't saved."
          : problem instanceof ApiError
            ? problem.message
            : "Saving failed. Try again.",
      );
    } finally {
      // Re-enable the buttons whatever happened.
      setPending(false);
    }
  }

  return (
    // aria-labelledby names the region for assistive tech's landmark list.
    <section className="pf-card" aria-labelledby="pf-edit-title">
      <div className="pf-card__head">
        <h2 className="pf-card__title" id="pf-edit-title">
          Edit profile
        </h2>
      </div>

      <form className="pf-form" onSubmit={handleSubmit}>
        {/* role="alert" so the failure is announced the moment it appears. */}
        {error ? (
          <p className="pf-form__error" role="alert">
            {error}
          </p>
        ) : null}

        {/* Required: an empty fullName would leave the account nameless everywhere. */}
        <div className="ui-field">
          <label className="ui-field__label" htmlFor="pf-edit-name">
            Full name
          </label>
          <input
            ref={firstFieldRef}
            id="pf-edit-name"
            className="ui-field__input"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            required
            maxLength={120}
            autoComplete="name"
          />
        </div>

        {/* ≤200 mirrors @Size(max = 200) on headline. */}
        <div className="ui-field">
          <label className="ui-field__label" htmlFor="pf-edit-headline">
            Headline
          </label>
          <input
            id="pf-edit-headline"
            className="ui-field__input"
            value={headline}
            onChange={(e) => setHeadline(e.target.value)}
            maxLength={200}
            placeholder="Senior React engineer · mentoring on architecture"
          />
        </div>

        {/* Bio has no server limit; a textarea because it renders as paragraphs. */}
        <div className="ui-field pf-form__wide">
          <label className="ui-field__label" htmlFor="pf-edit-bio">
            About
          </label>
          <textarea
            id="pf-edit-bio"
            className="ui-field__input pf-form__textarea"
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            rows={5}
          />
          <p className="ui-field__hint">A blank line starts a new paragraph.</p>
        </div>

        {/* ≤120 mirrors @Size on location. */}
        <div className="ui-field">
          <label className="ui-field__label" htmlFor="pf-edit-location">
            Location
          </label>
          <input
            id="pf-edit-location"
            className="ui-field__input"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            maxLength={120}
            autoComplete="address-level2"
          />
        </div>

        {/* ≤64 mirrors @Size on timezone; an IANA name is what scheduling uses. */}
        <div className="ui-field">
          <label className="ui-field__label" htmlFor="pf-edit-tz">
            Time zone
          </label>
          <input
            id="pf-edit-tz"
            className="ui-field__input"
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            // Required: the server can't clear a timezone (see buildChanges).
            required
            maxLength={64}
            placeholder="Asia/Kolkata"
          />
        </div>

        {/* type=url + an http(s) pattern: type=url alone would accept
            "javascript:…", which must never become an <img src>. */}
        <div className="ui-field pf-form__wide">
          <label className="ui-field__label" htmlFor="pf-edit-avatar">
            Photo URL
          </label>
          <input
            id="pf-edit-avatar"
            className="ui-field__input"
            type="url"
            value={avatarUrl}
            onChange={(e) => setAvatarUrl(e.target.value)}
            maxLength={2048}
            pattern="https?://.+"
            title="A link starting with http:// or https://"
            placeholder="https://…"
          />
        </div>

        {/* Skills field omitted until the backend can store skills (the
            rich-profile tables are a later migration). */}

        {/* A real checkbox (not a styled div) so Space toggles it and it's announced. */}
        <label className="pf-form__check pf-form__wide">
          <input
            type="checkbox"
            checked={isProvider}
            onChange={(e) => setIsProvider(e.target.checked)}
          />
          <span>I offer 1-on-1 sessions (shows the Session Provider badge)</span>
        </label>

        <div className="pf-form__actions pf-form__wide">
          {/* Cancel is type=button so Enter in a field still means Save. */}
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={onCancel} disabled={pending}>
            Cancel
          </button>
          <button type="submit" className="ui-btn ui-btn--sm" disabled={pending}>
            {/* The label itself reports progress, no separate spinner needed. */}
            {pending ? "Saving…" : "Save changes"}
          </button>
        </div>
      </form>
    </section>
  );
}
