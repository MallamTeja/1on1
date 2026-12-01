import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AppShell } from "../components/AppShell";
import { useAuth } from "../lib/auth";
// From usersApi, not lib/api + lib/types: in 1on1 those two files hold the
// auth surface only, and profile calls/types live in their own module.
import {
  fetchProfile,
  followUser,
  unfollowUser,
  initialsOf,
  safeHttpUrl,
} from "../lib/usersApi";
import type { ProfileResponse } from "../lib/usersApi";
// Offerings list + its type: the booking wave's client (lib/types is auth-only).
import { fetchUserOfferings, type OfferingResponse } from "../lib/sessionsApi";
// Request-a-session dialog; picks from server-generated slots.
import { BookingModal } from "../components/BookingModal";
// Intl price text, shared with the sessions inbox so both say "Free" the same way.
import { formatPrice } from "../features/sessions/bookingView";
// Owner-only inline editor (PATCH /api/users/me).
import { ProfileEditForm } from "../features/profile/ProfileEditForm";
// Wave 7: GET /api/users/:id/reviews exists now, so the ported list is mounted.
// CertificationsSection stays unrendered until its endpoints land (later wave).
import { ReviewsSection } from "../features/profile/ReviewsSection";
import {
  IconBriefcase,
  // Book button + offerings heading, as in the donor.
  IconCalendar,
  IconGlobe,
  IconGraduationCap,
  IconLink,
  IconMapPin,
  IconStar,
  IconVerified,
} from "../components/Icons";
import "./profile.css";

function ProfileSkeleton() {
  return (
    <div className="pf-skeleton" aria-hidden="true">
      <div className="pf-skeleton__hero" />
      <div className="pf-skeleton__card" />
      <div className="pf-skeleton__card" />
    </div>
  );
}

/**
 * Route entry: resolves whose profile this is, then mounts the view keyed on
 * that id. The key is the fix for review finding 3 — moving from /user/A to
 * /user/B must not carry A's loading/error/offerings state (or the
 * certification add/remove deltas) into B's page. A new key remounts the
 * whole subtree, so every piece of state starts fresh by construction rather
 * than by a reset line someone can forget. (The route-level ErrorBoundary key
 * happened to mask this; the explicit key stops depending on that.)
 */
export default function Profile() {
  // Present on /profile/:id and /user/:id; absent on /profile (= me).
  const { id } = useParams<{ id?: string }>();
  // The signed-in user, for resolving /profile to a real UUID.
  const { user: currentUser } = useAuth();
  // If no id param is provided in /profile, default to current signed-in user's id
  const targetId = id || (currentUser ? currentUser.id : "me");
  // Keyed remount per profile (see above).
  return <ProfileView key={targetId} targetId={targetId} />;
}

function ProfileView({ targetId }: { targetId: string }) {
  // updateUser pushes a saved rename into auth state so AppShell's rail
  // name and avatar initials update without a reload.
  const { user: currentUser, updateUser } = useAuth();
  const navigate = useNavigate();

  const [profile, setProfile] = useState<ProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // PUBLISHED offerings of the profile owner — what a visitor can book.
  const [offerings, setOfferings] = useState<OfferingResponse[]>([]);
  // Which offering the dialog is for; null = closed (the modal renders nothing).
  const [selectedOffering, setSelectedOffering] = useState<OfferingResponse | null>(null);

  // Follow interaction state
  const [following, setFollowing] = useState(false);
  const [followerCount, setFollowerCount] = useState(0);
  const [followInFlight, setFollowInFlight] = useState(false);
  // Whether the owner's edit form is open; only reachable when profile.self.
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let active = true;
    fetchProfile(targetId)
      .then(async (data) => {
        if (!active) return;
        setProfile(data);
        setFollowing(data.followedByViewer === true);
        setFollowerCount(data.followerCount);

        // Fetched for everyone, not only isProvider: creating an offering may
        // not flip that flag, and a hidden bookable offering is a lost booking.
        try {
          // Uses data.id, not targetId: targetId may still be "me".
          const page = await fetchUserOfferings(data.id);
          // The owner gets every status back; the profile shows what visitors see.
          if (active) setOfferings(page.content.filter((o) => o.status === "PUBLISHED"));
        } catch {
          // An offerings failure must not blank the whole profile.
          if (active) setOfferings([]);
        }
        if (active) setLoading(false);
      })
      .catch((err) => {
        if (active) {
          setError(
            err instanceof Error ? err.message : "Failed to load user profile",
          );
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [targetId]);

  async function handleToggleFollow() {
    if (!currentUser) {
      navigate("/login");
      return;
    }
    if (!profile || profile.self) return;

    const next = !following;
    setFollowing(next);
    setFollowerCount((prev) => (next ? prev + 1 : Math.max(0, prev - 1)));
    setFollowInFlight(true);

    try {
      if (next) {
        await followUser(profile.id);
      } else {
        await unfollowUser(profile.id);
      }
    } catch {
      // Revert optimistic state on error
      setFollowing(!next);
      setFollowerCount((prev) => (next ? Math.max(0, prev - 1) : prev + 1));
    } finally {
      setFollowInFlight(false);
    }
  }

  return (
    <AppShell>
      {loading ? (
        <ProfileSkeleton />
      ) : error || !profile ? (
        <main className="pf-main">
          <div className="pf-card" style={{ textAlign: "center", padding: "48px 24px" }}>
            <h1 className="pf-name">Profile Not Found</h1>
            <p className="ui-field__hint" style={{ marginTop: 8 }}>
              {error || "The requested user profile does not exist or has been removed."}
            </p>
            <div style={{ marginTop: 24 }}>
              <Link to="/search" className="ui-btn ui-btn--sm">
                Discover People
              </Link>
            </div>
          </div>
        </main>
      ) : (
        <main className="pf-main">
          {/* Hero Profile Card */}
          <section className="pf-hero">
            <div className="pf-cover" />
            <div className="pf-hero__content">
              <div className="pf-hero__top">
                <div className="pf-avatar-wrapper">
                  {/* avatarUrl is user-supplied: only http(s) may become an src. */}
                  {safeHttpUrl(profile.avatarUrl) ? (
                    <img
                      src={safeHttpUrl(profile.avatarUrl) ?? undefined}
                      alt={profile.fullName}
                      className="pf-avatar-img"
                    />
                  ) : (
                    <div className="pf-avatar" aria-hidden="true">
                      {initialsOf(profile.fullName)}
                    </div>
                  )}
                </div>

                <div className="pf-hero__actions">
                  {!profile.self ? (
                    <button
                      type="button"
                      className={`ui-btn ui-btn--sm${following ? " ui-btn--ghost" : ""}`}
                      onClick={handleToggleFollow}
                      disabled={followInFlight}
                      aria-pressed={following}
                    >
                      {following ? "Following" : "Follow"}
                    </button>
                  ) : null}
                  {/* Wave 7: DM entry point on someone else's profile. A Link, not a
                      button: /messages/with/:id gets-or-creates the thread and
                      redirects, so it is navigation and should open in a new tab too. */}
                  {!profile.self ? (
                    <Link
                      to={`/messages/with/${encodeURIComponent(profile.id)}`}
                      // Secondary hero style, same as "Edit profile", so Follow/Book stay primary.
                      className="ui-btn ui-btn--sm ui-btn--ghost"
                      // Smoke hook for the message entry point.
                      data-testid="profile-message"
                    >
                      Message
                    </Link>
                  ) : (
                    <>
                      <span className="ui-pill ui-pill--free">Your Profile</span>
                      {/* Hidden while open: the form has its own Cancel, and a
                          second toggle would be two controls for one state. */}
                      {!editing ? (
                        <button
                          type="button"
                          className="ui-btn ui-btn--sm ui-btn--ghost"
                          onClick={() => setEditing(true)}
                        >
                          Edit profile
                        </button>
                      ) : null}
                    </>
                  )}
                  {/* Visitors only, and only when something is bookable. */}
                  {!profile.self && offerings.length > 0 ? (
                    <button
                      type="button"
                      className="ui-btn ui-btn--sm"
                      // Shortcut: books the first published offering; the section below lists all.
                      onClick={() => setSelectedOffering(offerings[0])}
                      // Smoke hook for the hero booking entry point.
                      data-testid="profile-book"
                    >
                      <IconCalendar size={16} />
                      Book 1-on-1
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="pf-hero__identity">
                <div className="pf-name-row">
                  <h1 className="pf-name">{profile.fullName}</h1>
                  {profile.verificationStatus === "VERIFIED" ? (
                    <span
                      className="pf-badge-verified"
                      title="Verified Professional"
                      aria-label="Verified Account"
                    >
                      <IconVerified size={20} />
                    </span>
                  ) : null}
                  {profile.isProvider ? (
                    <span className="ui-pill ui-pill--confirmed">
                      Session Provider
                    </span>
                  ) : null}
                </div>

                <p className="pf-handle">@{profile.username}</p>

                {profile.headline ? (
                  <p className="pf-headline">{profile.headline}</p>
                ) : null}

                <div className="pf-meta-row">
                  {profile.location ? (
                    <span className="pf-meta-item">
                      <IconMapPin size={15} />
                      {profile.location}
                    </span>
                  ) : null}
                  {profile.timezone ? (
                    <span className="pf-meta-item">
                      <IconGlobe size={15} />
                      {profile.timezone}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Stats Row */}
              <div className="pf-stats">
                {profile.ratingAvg != null ? (
                  <div className="pf-stat">
                    <span className="pf-stat__rating">
                      <IconStar size={15} />
                      {profile.ratingAvg.toFixed(1)}
                    </span>
                    <span>
                      ({profile.ratingCount} review
                      {profile.ratingCount === 1 ? "" : "s"})
                    </span>
                  </div>
                ) : (
                  <div className="pf-stat">
                    <span>No reviews yet</span>
                  </div>
                )}

                <div className="pf-stat">
                  <span className="pf-stat__num ui-num">
                    {followerCount}
                  </span>
                  <span>follower{followerCount === 1 ? "" : "s"}</span>
                </div>

                <div className="pf-stat">
                  <span className="pf-stat__num ui-num">
                    {profile.followingCount}
                  </span>
                  <span>following</span>
                </div>
              </div>
            </div>
          </section>

          {/* Directly under the hero so the fields being edited sit next to
              where they render. Unmounted when closed, so reopening starts
              from the saved values, not an abandoned draft. */}
          {profile.self && editing ? (
            <ProfileEditForm
              profile={profile}
              onSaved={(updated) => {
                // The PATCH response is the whole new profile: render from it.
                setProfile(updated);
                // fullName is the only UserResponse field this form can change
                // (username/email aren't editable); the shell reads it from auth.
                updateUser({ fullName: updated.fullName });
                setEditing(false);
              }}
              onCancel={() => setEditing(false)}
            />
          ) : null}

          {/* Session Offerings: providers always (empty state included), anyone else once they publish one. */}
          {profile.isProvider || offerings.length > 0 ? (
            <section className="pf-card" id="offerings" data-testid="profile-offerings">
              <div className="pf-card__head">
                <h2 className="pf-card__title">
                  <IconCalendar size={20} />
                  Session Offerings
                </h2>
                {/* The owner manages offerings on /offerings; visitors see a count. */}
                {profile.self ? (
                  <Link to="/offerings" className="ui-btn ui-btn--sm ui-btn--ghost">
                    Manage offerings
                  </Link>
                ) : (
                  <span className="ui-label">{offerings.length} Available</span>
                )}
              </div>

              {/* Empty: honest line instead of an empty grid. */}
              {offerings.length === 0 ? (
                <p className="pf-empty-block">No public sessions published at this time.</p>
              ) : (
                <div className="pf-offerings-grid">
                  {/* One card per PUBLISHED offering. */}
                  {offerings.map((offering) => (
                    <article className="pf-offering" key={offering.id}>
                      <div className="pf-offering__top">
                        <div className="pf-offering__header">
                          {/* Free/paid tone, Intl text in the offering's own currency. */}
                          <span className={`ui-pill ${offering.isFree ? "ui-pill--free" : "ui-pill--paid"}`}>
                            {formatPrice(offering.priceAmount, offering.currency)}
                          </span>
                          {/* Format tells a visitor whether others will be in the room. */}
                          <span className="ui-label">{offering.format === "ONE_ON_ONE" ? "1-on-1" : "Group"}</span>
                        </div>

                        <h3 className="pf-offering__title">{offering.title}</h3>

                        {/* Optional long text; absent rather than an empty paragraph. */}
                        {offering.description ? <p className="pf-offering__desc">{offering.description}</p> : null}

                        {/* What to prepare — worth seeing before requesting. */}
                        {offering.requirements ? (
                          <div className="pf-offering__reqs">
                            <strong>Note:</strong> {offering.requirements}
                          </div>
                        ) : null}
                      </div>

                      <div className="pf-offering__foot">
                        {/* Length is the second thing people compare after price. */}
                        <span className="pf-offering__duration">⏱ {offering.durationMinutes} minutes</span>
                        {/* You can't book yourself; the owner sees a label instead. */}
                        {!profile.self ? (
                          <button
                            type="button"
                            className="ui-btn ui-btn--sm"
                            // Opens the dialog for this exact offering.
                            onClick={() => setSelectedOffering(offering)}
                            // Smoke hook; the n-th match is the n-th offering card.
                            data-testid="profile-request-session"
                          >
                            Request session
                          </button>
                        ) : (
                          <span className="ui-label">Your Offering</span>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          ) : null}

          {/* Wave 7: reviews right after offerings — they are the evidence a
              visitor weighs before booking. Keyed by profile.id (a real UUID;
              targetId may be "me"). Renders nothing when there are none. */}
          <ReviewsSection userId={profile.id} />

          {/* About / Bio Section */}
          {profile.bio ? (
            <section className="pf-card">
              <h2 className="pf-card__title">About</h2>
              <div className="pf-bio">
                {profile.bio.split(/\n{2,}/).map((paragraph, idx) => (
                  <p key={idx}>{paragraph}</p>
                ))}
              </div>
            </section>
          ) : null}

          {/* Skills Section */}
          {profile.skills && profile.skills.length > 0 ? (
            <section className="pf-card">
              <h2 className="pf-card__title">Skills & Expertise</h2>
              <div className="pf-skills-wrap">
                {profile.skills.map((skill) => (
                  <div
                    key={skill.skillId}
                    className={`pf-skill-chip${skill.primary ? " pf-skill-chip--primary" : ""}`}
                  >
                    <span>{skill.name}</span>
                    {skill.yearsExperience != null ? (
                      <span className="pf-skill-chip__exp ui-num">
                        {skill.yearsExperience}y
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Experience Section */}
          {profile.experience && profile.experience.length > 0 ? (
            <section className="pf-card">
              <h2 className="pf-card__title">
                <IconBriefcase size={20} />
                Experience
              </h2>
              <div className="pf-timeline">
                {profile.experience.map((exp) => (
                  <div className="pf-item" key={exp.id}>
                    <div className="pf-item__icon">
                      <IconBriefcase size={18} />
                    </div>
                    <div className="pf-item__content">
                      <h3 className="pf-item__title">{exp.title}</h3>
                      <p className="pf-item__subtitle">
                        {exp.company}
                        {exp.location ? ` · ${exp.location}` : ""}
                        {exp.employmentType
                          ? ` · ${exp.employmentType.replace(/_/g, " ")}`
                          : ""}
                      </p>
                      <p className="pf-item__date">
                        {exp.startDate} – {exp.current ? "Present" : exp.endDate}
                      </p>
                      {exp.description ? (
                        <p className="pf-item__desc">{exp.description}</p>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Education Section */}
          {profile.education && profile.education.length > 0 ? (
            <section className="pf-card">
              <h2 className="pf-card__title">
                <IconGraduationCap size={20} />
                Education
              </h2>
              <div className="pf-timeline">
                {profile.education.map((edu) => (
                  <div className="pf-item" key={edu.id}>
                    <div className="pf-item__icon">
                      <IconGraduationCap size={18} />
                    </div>
                    <div className="pf-item__content">
                      <h3 className="pf-item__title">{edu.institution}</h3>
                      <p className="pf-item__subtitle">
                        {edu.degree}
                        {edu.fieldOfStudy ? ` · ${edu.fieldOfStudy}` : ""}
                        {edu.grade ? ` (${edu.grade})` : ""}
                      </p>
                      {edu.startYear || edu.endYear ? (
                        <p className="pf-item__date">
                          {edu.startYear} – {edu.endYear ?? "Present"}
                        </p>
                      ) : null}
                      {edu.description ? (
                        <p className="pf-item__desc">{edu.description}</p>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* CertificationsSection omitted until the certifications endpoints
              exist (later wave). */}

          {/* Projects Section */}
          {profile.projects && profile.projects.length > 0 ? (
            <section className="pf-card">
              <h2 className="pf-card__title">
                <IconLink size={20} />
                Projects
              </h2>
              <div className="pf-projects-grid">
                {profile.projects.map((proj) => (
                  <article className="pf-project-card" key={proj.id}>
                    <h3 className="pf-project-card__title">
                      {proj.title}
                      {proj.url && safeHttpUrl(proj.url) ? (
                        <a
                          href={proj.url}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Visit ${proj.title}`}
                        >
                          <IconLink size={15} />
                        </a>
                      ) : null}
                    </h3>
                    {proj.description ? (
                      <p className="pf-project-card__desc">
                        {proj.description}
                      </p>
                    ) : null}
                    {proj.techStack && proj.techStack.length > 0 ? (
                      <div className="pf-tags">
                        {proj.techStack.map((tech) => (
                          <span className="pf-tag" key={tech}>
                            {tech}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            </section>
          ) : null}

          {/* Links Section */}
          {profile.links && profile.links.length > 0 ? (
            <section className="pf-card">
              <h2 className="pf-card__title">Links & Presence</h2>
              <div className="pf-links-wrap">
                {profile.links.map((link) => {
                  const safe = safeHttpUrl(link.url);
                  if (!safe) return null;
                  return (
                    <a
                      key={link.id}
                      className="pf-link-btn"
                      href={safe}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <IconLink size={15} />
                      <span>{link.label || link.linkType}</span>
                    </a>
                  );
                })}
              </div>
            </section>
          ) : null}
        </main>
      )}
      {/* One dialog for the page; open = an offering is selected. */}
      <BookingModal
        isOpen={selectedOffering !== null}
        offering={selectedOffering}
        providerName={profile?.fullName ?? ""}
        // Closing just clears the selection; the modal resets its own state.
        onClose={() => setSelectedOffering(null)}
      />
    </AppShell>
  );
}
