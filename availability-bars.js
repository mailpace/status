/*
 * 90-day availability strips for MailPace Status.
 * Adapted from the Upptime availability-bars approach used by Ansible Community Status.
 * Reads Upptime's summary.json and each site's history YAML from the repository.
 */
(function () {
  "use strict";

  const rawBase = "https://raw.githubusercontent.com/mailpace/status/master";
  const degradedIssuesUrl =
    "https://api.github.com/repos/mailpace/status/issues?state=all&labels=degraded&per_page=100";
  const degradedCacheKey = "mailpace-degraded-intervals-v1";
  const degradedCacheTtl = 5 * 60 * 1000;
  const dayCount = 90;
  let sitesBySlug = new Map();

  function dateKey(date) {
    return [
      date.getUTCFullYear(),
      String(date.getUTCMonth() + 1).padStart(2, "0"),
      String(date.getUTCDate()).padStart(2, "0"),
    ].join("-");
  }

  function readStartTime(yaml) {
    const match = yaml.match(/^startTime:\s*(.+?)\s*$/m);
    if (!match) return null;
    const date = new Date(match[1]);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  async function loadStartTime(slug) {
    try {
      const response = await fetch(
        `${rawBase}/history/${encodeURIComponent(slug)}.yml`,
        { cache: "no-store" },
      );
      if (!response.ok) return null;
      return readStartTime(await response.text());
    } catch (_error) {
      return null;
    }
  }

  function readCachedDegradedIntervals() {
    try {
      const raw = localStorage.getItem(degradedCacheKey);
      if (!raw) return null;
      const cached = JSON.parse(raw);
      if (
        !cached ||
        !Array.isArray(cached.intervals) ||
        Date.now() - cached.savedAt > degradedCacheTtl
      ) {
        return null;
      }
      return cached.intervals;
    } catch (_error) {
      return null;
    }
  }

  function writeCachedDegradedIntervals(intervals) {
    try {
      localStorage.setItem(
        degradedCacheKey,
        JSON.stringify({ savedAt: Date.now(), intervals }),
      );
    } catch (_error) {}
  }

  async function loadDegradedIntervals() {
    const cached = readCachedDegradedIntervals();
    if (cached) return cached;

    try {
      const response = await fetch(degradedIssuesUrl, {
        headers: { Accept: "application/vnd.github+json" },
        cache: "no-store",
      });
      if (!response.ok) return [];
      const issues = await response.json();
      const intervals = issues
        .map((issue) => ({
          start: new Date(issue.created_at).getTime(),
          end: issue.closed_at ? new Date(issue.closed_at).getTime() : Date.now(),
          labels: (issue.labels || []).map((label) =>
            typeof label === "string" ? label : label.name,
          ),
        }))
        .filter(
          (issue) =>
            Number.isFinite(issue.start) &&
            Number.isFinite(issue.end) &&
            issue.end > issue.start,
        );
      writeCachedDegradedIntervals(intervals);
      return intervals;
    } catch (_error) {
      return [];
    }
  }

  function issueAppliesToSite(issue, summary) {
    const componentLabels = issue.labels.filter((label) =>
      label.startsWith("degraded-"),
    );
    if (componentLabels.includes(`degraded-${summary.slug}`)) return true;
    if (componentLabels.length) return false;
    // Legacy/current degraded incidents with only the `degraded` label apply to
    // the MailPace app/API components, which share the same endpoint and history.
    return summary.url === "https://app.mailpace.com/health";
  }

  function formatDuration(minutes) {
    if (minutes >= 60) {
      return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    }
    return `${minutes}m`;
  }

  function uptimeRows(site, startTime, degradedIntervals) {
    const now = new Date();
    const todayStart = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
    );
    const todayElapsed = Math.max(
      0,
      Math.floor((now.getTime() - todayStart) / 60000),
    );
    const rows = [];

    for (let offset = dayCount - 1; offset >= 0; offset -= 1) {
      const day = new Date(todayStart);
      day.setUTCDate(day.getUTCDate() - offset);
      const key = dateKey(day);
      const dayStart = day.getTime();
      const dayEnd = dayStart + 1440 * 60000;

      if (!startTime || startTime.getTime() >= dayEnd) {
        rows.push({
          key,
          tier: "nodata",
          minutesDown: null,
          degradedMinutes: 0,
          observed: 0,
        });
        continue;
      }

      const observedFrom = Math.max(dayStart, startTime.getTime());
      const observedTo = Math.min(dayEnd, now.getTime());
      let observed = Math.max(
        0,
        Math.floor((observedTo - observedFrom) / 60000),
      );
      if (dayStart === todayStart) observed = Math.min(observed, todayElapsed);

      if (!observed) {
        rows.push({
          key,
          tier: "nodata",
          minutesDown: null,
          degradedMinutes: 0,
          observed: 0,
        });
        continue;
      }

      const reported = Number((site.dailyMinutesDown || {})[key] || 0);
      const minutesDown = Math.min(Math.max(0, reported), observed);
      const downFraction = minutesDown / observed;
      const degradedMinutes = Math.round(
        degradedIntervals.reduce((total, issue) => {
          const from = Math.max(observedFrom, issue.start);
          const to = Math.min(observedTo, issue.end);
          return total + Math.max(0, to - from) / 60000;
        }, 0),
      );
      let tier =
        minutesDown === 0
          ? "up"
          : downFraction < 0.01
            ? "minor"
            : downFraction < 0.05
              ? "major"
              : "outage";
      if (minutesDown === 0 && degradedMinutes > 0) tier = "degraded";

      rows.push({ key, tier, minutesDown, degradedMinutes, observed });
    }

    return rows;
  }

  function describe(row) {
    if (row.minutesDown === null) return "Not yet monitored";
    const parts = [];
    if (row.minutesDown) parts.push(`${formatDuration(row.minutesDown)} downtime`);
    if (row.degradedMinutes) {
      parts.push(`${formatDuration(row.degradedMinutes)} degraded`);
    }
    return parts.length ? parts.join(" · ") : "No downtime recorded";
  }

  function addBars(article, site, startTime, degradedIntervals) {
    if (article.dataset.availabilityBars === "true") return;

    const heading = article.querySelector("h4");
    const valueBlocks = Array.from(article.children).filter(
      (child) => child.tagName === "DIV",
    );
    const uptimeBlock = valueBlocks[0];
    const uptimeValue = uptimeBlock && uptimeBlock.querySelector(".data");
    if (!heading || !uptimeBlock || !uptimeValue) return;

    article.dataset.availabilityBars = "true";

    const topRow = document.createElement("div");
    topRow.className = "mailpace-card-top";
    article.insertBefore(topRow, heading);
    topRow.append(heading, uptimeBlock);

    uptimeBlock.classList.add("mailpace-uptime");
    uptimeBlock.replaceChildren(uptimeValue);
    valueBlocks.slice(1).forEach((block) => block.remove());

    const rows = uptimeRows(site, startTime, degradedIntervals);
    const observed = rows.reduce((total, row) => total + row.observed, 0);
    const downtime = rows.reduce(
      (total, row) => total + (row.minutesDown === null ? 0 : row.minutesDown),
      0,
    );
    if (observed > 0) {
      uptimeValue.textContent = `${(100 - (downtime / observed) * 100).toFixed(2)}%`;
    }

    const bars = document.createElement("div");
    bars.className = "mailpace-availability-bars";
    bars.setAttribute("role", "img");
    bars.setAttribute(
      "aria-label",
      `Last ${dayCount} days of availability for ${site.name}`,
    );

    rows.forEach((row) => {
      const bar = document.createElement("span");
      bar.className = "mailpace-day";
      bar.dataset.tier = row.tier;
      bar.dataset.tip = `${row.key} UTC\n${describe(row)}`;
      bar.setAttribute("aria-hidden", "true");
      bars.appendChild(bar);
    });

    article.appendChild(bars);
  }

  function slugFor(article) {
    const link = article.querySelector("h4 a");
    if (!link) return null;
    const match = new URL(link.href, window.location.origin).pathname.match(
      /\/history\/([^/]+)/,
    );
    return match ? decodeURIComponent(match[1]) : null;
  }

  function decorateCards() {
    const liveStatus = document.querySelector("section.live-status");
    const liveStatusHeading = liveStatus && liveStatus.previousElementSibling;
    if (liveStatusHeading && liveStatusHeading.querySelector("form")) {
      liveStatusHeading.classList.add("mailpace-history-heading");
    }

    document
      .querySelectorAll("section.live-status article")
      .forEach((article) => {
        const slug = slugFor(article);
        const site = slug && sitesBySlug.get(slug);
        if (site) {
          addBars(
            article,
            site.summary,
            site.startTime,
            site.degradedIntervals,
          );
        }
      });
  }

  async function start() {
    try {
      const response = await fetch(`${rawBase}/history/summary.json`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const summaries = await response.json();
      const degradedIssues = await loadDegradedIntervals();
      const entries = await Promise.all(
        summaries.map(async (summary) => [
          summary.slug,
          {
            summary,
            startTime: await loadStartTime(summary.slug),
            degradedIntervals: degradedIssues.filter((issue) =>
              issueAppliesToSite(issue, summary),
            ),
          },
        ]),
      );
      sitesBySlug = new Map(entries);
      decorateCards();
    } catch (_error) {
      // Leave the normal Upptime cards intact if the public history data is unavailable.
    }
  }

  function initialize() {
    const observer = new MutationObserver(decorateCards);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    start();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize, { once: true });
  } else {
    initialize();
  }
})();
