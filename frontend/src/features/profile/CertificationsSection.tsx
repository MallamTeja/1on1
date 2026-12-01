// useCallback memoises the loader (useResource's dependency); state holds
// the add/remove deltas and the add-form fields.
import { useCallback, useState } from "react";
// Error classes turn a failure into a message that says whether retrying helps.
import { ApiError, NetworkError } from "../../lib/api";
// Shared fetch-state hook, the project's standard for load/fail/retry.
import { useResource } from "../../lib/useResource";
// User-supplied links must be http(s) before they become an href.
// usersApi holds safeHttpUrl in 1on1 (lib/types.ts is the auth types file).
import { safeHttpUrl } from "../../lib/usersApi";
// The three certification endpoints.
import { fetchCertifications, recordExternalCertification, revokeCertification } from "./api";
// Row and request shapes mirrored from CertificationDtos.java.
import type { CertificationResponse, RecordExternalCertificationRequest } from "./types";

// "2025-03-14" → "14 Mar 2025". Parsed as UTC-less parts so a LocalDate never
// shifts a day in timezones west of UTC (new Date("2025-03-14") is UTC midnight).
function formatDay(isoDay: string): string {
  // LocalDate arrives as exactly YYYY-MM-DD.
  const [year, month, day] = isoDay.split("-").map(Number);
  // Local-time constructor: the calendar day the issuer printed stays the same.
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

// Blank optional fields go over the wire as null, matching the Java record.
function orNull(value: string): string | null {
  // Trimmed so whitespace-only input counts as empty.
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// The add form's empty state, reused to reset after a successful save.
const EMPTY_FORM = {
  title: "",
  issuer: "",
  issuedOn: "",
  expiresOn: "",
  externalCredentialId: "",
  externalUrl: "",
};

/**
 * Certifications on a profile: GET /api/users/{userId}/certifications for
 * everyone; the owner can also add an external one and remove any.
 *
 * DELETE is a soft revoke — the row stays for audit and the listing still
 * returns it with `revoked: true`. Revoked rows are hidden here: a profile is
 * a presentation of what someone currently holds, and showing a "deleted"
 * item would read as a failed delete.
 */
export function CertificationsSection({ userId, isSelf }: { userId: string; isSelf: boolean }) {
  // Re-created only when the profile changes, so useResource fetches once per profile.
  const load = useCallback(() => fetchCertifications(userId), [userId]);
  // status drives loading/error UI; reload backs the Retry button.
  const { status, data, reload } = useResource(load);
  // Local deltas on top of the loaded page, so add/remove show instantly
  // without a refetch (useResource blanks its data while reloading, which
  // would flicker the whole list).
  const [added, setAdded] = useState<CertificationResponse[]>([]);
  // Ids removed this visit; a Set for O(1) lookups in the filter below.
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set());
  // Derived, not stored: newest additions first, revoked and removed rows
  // hidden. Deriving avoids a sync effect that would flash an empty list.
  const items = [...added, ...(data?.content ?? [])].filter(
    (cert) => !cert.revoked && !removedIds.has(cert.id),
  );
  // Whether the owner's add form is open.
  const [adding, setAdding] = useState(false);
  // Controlled add-form values.
  const [form, setForm] = useState(EMPTY_FORM);
  // One in-flight flag for both add and remove, so they can't interleave.
  const [pending, setPending] = useState(false);
  // The latest mutation failure, shown above the list.
  const [actionError, setActionError] = useState<string | null>(null);

  // Same three-way message as the profile editor, so failures read consistently.
  function explain(problem: unknown, fallback: string): string {
    if (problem instanceof NetworkError) return "1on1 couldn't be reached. Try again.";
    if (problem instanceof ApiError) return problem.message;
    return fallback;
  }

  // Updates one field of the add form without retyping the others.
  function setField(field: keyof typeof EMPTY_FORM) {
    return (event: React.ChangeEvent<HTMLInputElement>) =>
      setForm((prev) => ({ ...prev, [field]: event.target.value }));
  }

  // Native validation (required, type=date, pattern) has passed when this runs.
  async function handleAdd(event: React.FormEvent<HTMLFormElement>) {
    // Prevent the browser's full-page form post.
    event.preventDefault();
    // Ignore repeated Enter presses mid-request.
    if (pending) return;
    // Body matches RecordExternalCertificationRequest; optional blanks become null.
    const body: RecordExternalCertificationRequest = {
      title: form.title.trim(),
      issuer: form.issuer.trim(),
      issuedOn: form.issuedOn,
      expiresOn: orNull(form.expiresOn),
      externalCredentialId: orNull(form.externalCredentialId),
      externalUrl: orNull(form.externalUrl),
    };
    // Clear the previous failure before trying again.
    setActionError(null);
    setPending(true);
    try {
      // The 201 body is the new row — show it first without a refetch.
      const created = await recordExternalCertification(body);
      setAdded((prev) => [created, ...prev]);
      // Reset and close so the next add starts clean.
      setForm(EMPTY_FORM);
      setAdding(false);
    } catch (problem) {
      // Keep the form open with its values so nothing typed is lost.
      setActionError(explain(problem, "Adding the certification failed."));
    } finally {
      setPending(false);
    }
  }

  // Remove = soft revoke; confirmed first because there is no undo endpoint.
  async function handleRemove(cert: CertificationResponse) {
    // Native confirm: keyboard- and screen-reader-accessible with zero code.
    if (!window.confirm(`Remove "${cert.title}" from your profile? This can't be undone.`)) return;
    setActionError(null);
    setPending(true);
    try {
      // Server marks it revoked; the response row isn't needed.
      await revokeCertification(cert.id);
      // Hide it locally, matching how revoked rows are hidden on load.
      setRemovedIds((prev) => new Set(prev).add(cert.id));
    } catch (problem) {
      setActionError(explain(problem, "Removing the certification failed."));
    } finally {
      setPending(false);
    }
  }

  // Someone else's profile with nothing to show: render no empty card at all,
  // matching how Profile hides its other empty sections.
  if (!isSelf && status === "ready" && items.length === 0) return null;
  // Visitors don't need a loading placeholder for a secondary section.
  if (!isSelf && status === "loading") return null;

  return (
    // Labelled region so it appears by name in a screen reader's landmarks.
    <section className="pf-card" aria-labelledby="pf-certs-title">
      <div className="pf-card__head">
        <h2 className="pf-card__title" id="pf-certs-title">
          Certifications
        </h2>
        {/* Only the owner can add, and only while the form is closed. */}
        {isSelf && !adding ? (
          <button
            type="button"
            className="ui-btn ui-btn--sm ui-btn--ghost"
            onClick={() => setAdding(true)}
            disabled={pending}
          >
            Add certification
          </button>
        ) : null}
      </div>

      {/* Announced immediately when a mutation fails. */}
      {actionError ? (
        <p className="pf-form__error" role="alert">
          {actionError}
        </p>
      ) : null}

      {/* The owner's add form, inline so context (the list) stays visible. */}
      {isSelf && adding ? (
        <form className="pf-form" onSubmit={handleAdd} aria-label="Add a certification">
          {/* Limits mirror RecordExternalCertificationRequest's @Size/@NotBlank. */}
          <div className="ui-field">
            <label className="ui-field__label" htmlFor="pf-cert-title">
              Title
            </label>
            <input
              id="pf-cert-title"
              className="ui-field__input"
              value={form.title}
              onChange={setField("title")}
              required
              maxLength={200}
              placeholder="AWS Solutions Architect – Associate"
            />
          </div>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor="pf-cert-issuer">
              Issuer
            </label>
            <input
              id="pf-cert-issuer"
              className="ui-field__input"
              value={form.issuer}
              onChange={setField("issuer")}
              required
              maxLength={200}
              placeholder="Amazon Web Services"
            />
          </div>
          {/* type=date yields exactly the YYYY-MM-DD a Java LocalDate parses. */}
          <div className="ui-field">
            <label className="ui-field__label" htmlFor="pf-cert-issued">
              Issued on
            </label>
            <input
              id="pf-cert-issued"
              className="ui-field__input"
              type="date"
              value={form.issuedOn}
              onChange={setField("issuedOn")}
              required
            />
          </div>
          {/* min= the issue date, so the browser blocks an expiry before it. */}
          <div className="ui-field">
            <label className="ui-field__label" htmlFor="pf-cert-expires">
              Expires on (optional)
            </label>
            <input
              id="pf-cert-expires"
              className="ui-field__input"
              type="date"
              value={form.expiresOn}
              onChange={setField("expiresOn")}
              min={form.issuedOn || undefined}
            />
          </div>
          <div className="ui-field">
            <label className="ui-field__label" htmlFor="pf-cert-credential">
              Credential ID (optional)
            </label>
            <input
              id="pf-cert-credential"
              className="ui-field__input"
              value={form.externalCredentialId}
              onChange={setField("externalCredentialId")}
              maxLength={160}
            />
          </div>
          {/* http(s) only: this URL becomes a link on a public profile. */}
          <div className="ui-field">
            <label className="ui-field__label" htmlFor="pf-cert-url">
              Verification link (optional)
            </label>
            <input
              id="pf-cert-url"
              className="ui-field__input"
              type="url"
              value={form.externalUrl}
              onChange={setField("externalUrl")}
              maxLength={2048}
              pattern="https?://.+"
              title="A link starting with http:// or https://"
              placeholder="https://…"
            />
          </div>
          <div className="pf-form__actions pf-form__wide">
            {/* Closing discards the draft; nothing was sent yet. */}
            <button
              type="button"
              className="ui-btn ui-btn--sm ui-btn--ghost"
              onClick={() => {
                setAdding(false);
                setForm(EMPTY_FORM);
              }}
              disabled={pending}
            >
              Cancel
            </button>
            <button type="submit" className="ui-btn ui-btn--sm" disabled={pending}>
              {pending ? "Adding…" : "Add"}
            </button>
          </div>
        </form>
      ) : null}

      {/* Load states: the owner sees them; visitors returned null above. */}
      {status === "loading" ? (
        <p className="pf-empty-block" role="status">
          Loading certifications…
        </p>
      ) : status === "failed" ? (
        <div className="pf-empty-block">
          <p>Certifications couldn't be loaded.</p>
          {/* Retry re-runs the same GET through useResource. */}
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={reload}>
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        // Only reachable for the owner: tells them what the button is for.
        <p className="pf-empty-block">Add credentials you hold so people can see them on your profile.</p>
      ) : (
        <ul className="pf-certs">
          {items.map((cert) => {
            // Never render a user-supplied javascript: URL as a link.
            const link = safeHttpUrl(cert.externalUrl);
            return (
              <li className="pf-cert" key={cert.id}>
                <div className="pf-cert__body">
                  <h3 className="pf-item__title">{cert.title}</h3>
                  <p className="pf-item__subtitle">
                    {cert.issuer}
                    {/* PLATFORM rows are hashed and issued by 1on1 itself — worth saying. */}
                    {cert.certificationKind === "PLATFORM" ? " · Issued on 1on1" : ""}
                  </p>
                  <p className="pf-item__date">
                    Issued {formatDay(cert.issuedOn)}
                    {cert.expiresOn ? ` · Expires ${formatDay(cert.expiresOn)}` : ""}
                    {cert.externalCredentialId ? ` · ID ${cert.externalCredentialId}` : ""}
                  </p>
                  {link ? (
                    // noreferrer: don't leak the profile URL to the issuer's site.
                    <a className="pf-cert__link" href={link} target="_blank" rel="noreferrer">
                      Verify credential
                    </a>
                  ) : null}
                </div>
                {isSelf ? (
                  // aria-label names *which* certificate, since every row says "Remove".
                  <button
                    type="button"
                    className="ui-btn ui-btn--sm ui-btn--ghost"
                    onClick={() => handleRemove(cert)}
                    disabled={pending}
                    aria-label={`Remove ${cert.title}`}
                  >
                    Remove
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
