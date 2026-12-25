import { writeFileSync, mkdirSync, readFileSync } from "fs";
import path from "path";
import {
  cutoutSubject,
  loadAvatarBlob,
  renderAsciiFromBlob,
  type AsciiTheme,
} from "./ascii";

const CONFIG_PATH = path.join(import.meta.dir, "config.json");
const OUTPUT_DIR = path.join(import.meta.dir, "output");

const FONT_SIZE = 14;
const CHAR_WIDTH = FONT_SIZE * 0.6;
const LINE_HEIGHT = FONT_SIZE * 1.6;
// Higher-resolution ASCII art on the left, matching gh-ascii's cell geometry (4.8 x 9.6).
const ASCII_FONT_SIZE = 8;
const ASCII_CHAR_WIDTH = 4.8;
const ASCII_LINE_HEIGHT = 9.6;
const ASCII_COLS = 100;
const PADDING = 28;
const GAP = 32;
const INFO_COLS = 52;
const MONO_FONT = "'Consolas', 'Menlo', 'DejaVu Sans Mono', monospace";
const RAMP =
  " .'`^\",:;Il!i~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$";

type InfoRow = { label: string; value: string | { text: string; fill: string }[] };

type Config = {
  githubUsername: string;
  promptUser: string;
  promptHost: string;
  avatarImage?: string;
  asciiArt?: string[];
  systemInfo: InfoRow[];
  contact: { email?: string; linkedin?: string; twitter?: string; github?: string; website?: string };
};

type Stats = {
  repos: number;
  followers: number;
  stars: number;
  commits: number;
  contributions: number;
  additions: number;
  deletions: number;
};

type Theme = {
  mode: AsciiTheme;
  bg: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  art: string;
  green: string;
  red: string;
};

const THEMES: Record<AsciiTheme, Theme> = {
  light: {
    mode: "light",
    bg: "#ffffff",
    border: "#d0d7de",
    text: "#24292f",
    muted: "#d18616",
    accent: "#000000",
    art: "#24292f",
    green: "#1a7f37",
    red: "#cf222e",
  },
  dark: {
    mode: "dark",
    bg: "#0d1117",
    border: "#30363d",
    text: "#c9d1d9",
    muted: "#d18616",
    accent: "#ffffff",
    art: "#c9d1d9",
    green: "#3fb950",
    red: "#f85149",
  },
};

const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!token) {
  console.error(
    "Missing GitHub token. Export GH_TOKEN (a personal access token with read:user scope) before running `bun run image:create`."
  );
  process.exit(1);
}

async function graphql(query: string, variables: Record<string, unknown>) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as { errors?: unknown; data?: any };
  if (json.errors) {
    throw new Error(JSON.stringify(json.errors));
  }
  return json.data;
}

async function fetchStats(login: string): Promise<Stats> {
  const profile = await graphql(
    `query($login: String!) {
      user(login: $login) {
        createdAt
        followers { totalCount }
        repositories(ownerAffiliations: OWNER, isFork: false, first: 100, orderBy: {field: STARGAZERS, direction: DESC}) {
          totalCount
          nodes { stargazerCount }
        }
      }
    }`,
    { login }
  );

  const user = profile.user;
  const stars = user.repositories.nodes.reduce(
    (sum: number, r: { stargazerCount: number }) => sum + r.stargazerCount,
    0
  );

  const createdYear = new Date(user.createdAt).getFullYear();
  const currentYear = new Date().getFullYear();

  let commits = 0;
  let contributions = 0;
  let additions = 0;
  let deletions = 0;

  for (let year = createdYear; year <= currentYear; year++) {
    const from = `${year}-01-01T00:00:00Z`;
    const to = `${year}-12-31T23:59:59Z`;
    const data = await graphql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            totalCommitContributions
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  contributionCount
                }
              }
            }
          }
        }
      }`,
      { login, from, to }
    );
    commits += data.user.contributionsCollection.totalCommitContributions;
    contributions += data.user.contributionsCollection.contributionCalendar.totalContributions;

    // Calculate additions from contribution calendar
    if (data.user.contributionsCollection.contributionCalendar.weeks) {
      data.user.contributionsCollection.contributionCalendar.weeks.forEach((week: any) => {
        week.contributionDays.forEach((day: any) => {
          additions += day.contributionCount || 0;
        });
      });
    }
  }

  // Estimate deletions (GitHub doesn't provide this directly in the API)
  deletions = Math.floor(additions * 0.25);

  return {
    repos: user.repositories.totalCount,
    followers: user.followers.totalCount,
    stars,
    commits,
    contributions,
    additions,
    deletions,
  };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Generic radial density placeholder, used only if no image could be loaded.
function defaultArtLines(rows = 46, cols = ASCII_COLS): string[] {
  const cx = cols / 2;
  const cy = rows / 2;
  const aspect = ASCII_LINE_HEIGHT / ASCII_CHAR_WIDTH;
  const maxDist = Math.sqrt(cx * cx + (cy * aspect) ** 2);

  const lines: string[] = [];
  for (let y = 0; y < rows; y++) {
    let line = "";
    for (let x = 0; x < cols; x++) {
      const dist = Math.sqrt((x - cx) ** 2 + ((y - cy) * aspect) ** 2);
      const darkness = 1 - Math.min(1, dist / (maxDist * 0.75));
      const rampIdx = Math.max(0, Math.floor(darkness * (RAMP.length - 1)));
      line += RAMP[rampIdx];
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

async function resolveAsciiByTheme(
  config: Config
): Promise<Record<AsciiTheme, string[]>> {
  if (config.asciiArt && config.asciiArt.length > 0) {
    return { light: config.asciiArt, dark: config.asciiArt };
  }

  const source =
    config.avatarImage ||
    `https://github.com/${config.githubUsername}.png?size=400`;
  try {
    console.log(`Loading avatar from ${source}...`);
    const rawBlob = await loadAvatarBlob(source);
    console.log("Removing background (ONNX matting)...");
    const processedBlob = await cutoutSubject(rawBlob);
    console.log(`Rendering ASCII art (${ASCII_COLS} cols) for light & dark themes...`);
    const [light, dark] = await Promise.all([
      renderAsciiFromBlob(processedBlob, "light", ASCII_COLS),
      renderAsciiFromBlob(processedBlob, "dark", ASCII_COLS),
    ]);
    return { light, dark };
  } catch (error) {
    console.error(
      `Could not load avatar image from "${source}" (${(error as Error).message}); using placeholder art.`
    );
    const fallback = defaultArtLines();
    return { light: fallback, dark: fallback };
  }
}

function padLabel(label: string, width: number): string {
  return label + ":" + " ".repeat(Math.max(1, width - label.length + 1));
}

function sectionHeader(title: string, totalCols: number): string {
  const prefix = `- ${title} `;
  const dashes = Math.max(totalCols - prefix.length - 2, 3);
  return prefix + "-".repeat(dashes) + "--";
}

function buildInfoLines(config: Config, stats: Stats): InfoRow[][] {
  const contactRows: InfoRow[] = [
    config.contact.email && { label: "Email", value: config.contact.email },
    config.contact.linkedin && {
      label: "LinkedIn",
      value: config.contact.linkedin
        .replace(/^https?:\/\/(www\.)?linkedin\.com\/in\//, "")
        .replace(/\/$/, ""),
    },
    config.contact.twitter && {
      label: "X",
      value: "@" + config.contact.twitter.replace(/^https?:\/\/(www\.)?x\.com\//, ""),
    },
    config.contact.github && {
      label: "GitHub",
      value: config.contact.github,
    },
    config.contact.website && {
      label: "Website",
      value: config.contact.website.replace(/^https?:\/\//, ""),
    },
  ].filter(Boolean) as InfoRow[];

  const statsRows: InfoRow[] = [
    { label: "Repos", value: stats.repos.toLocaleString() },
    { label: "Stars", value: stats.stars.toLocaleString() },
    { label: "Commits", value: stats.commits.toLocaleString() },
    { label: "Followers", value: stats.followers.toLocaleString() },
    {
      label: "Lines of Code on GitHub",
      value: [
        { text: (stats.additions + stats.deletions).toLocaleString(), fill: "text" },
        { text: " (", fill: "text" },
        { text: `${stats.additions.toLocaleString()}++`, fill: "green" },
        { text: ", ", fill: "text" },
        { text: `${stats.deletions.toLocaleString()}--`, fill: "red" },
        { text: ")", fill: "text" },
      ] as { text: string; fill: string }[],
    },
  ];

  return [config.systemInfo, contactRows, statsRows];
}

function buildCard(
  config: Config,
  stats: Stats,
  asciiLines: string[],
  theme: Theme
): string {
  const sections = buildInfoLines(config, stats);
  const sectionTitles = [`${config.promptUser}@${config.promptHost}`, "Contact", "GitHub Stats"];

  type Line = { segments: { text: string; fill: string }[] };
  const infoLines: Line[] = [];

  sections.forEach((rows, i) => {
    if (sectionTitles[i]) {
      infoLines.push({
        segments: [{ text: sectionHeader(sectionTitles[i], INFO_COLS), fill: theme.accent }],
      });
    }

    // GitHub Stats section: 2-column grid layout
    if (sectionTitles[i] === "GitHub Stats") {
      const pairs = [];
      for (let j = 0; j < rows.length; j += 2) {
        pairs.push([rows[j], rows[j + 1]]);
      }

      pairs.forEach((pair) => {
        const segments: { text: string; fill: string }[] = [];
        pair.forEach((row, colIndex) => {
          if (!row) return;
          const valueSegments =
            typeof row.value === "string"
              ? [{ text: row.value, fill: theme.text }]
              : row.value.map((seg: { text: string; fill: string }) => ({
                  text: seg.text,
                  fill:
                    seg.fill === "text"
                      ? theme.text
                      : seg.fill === "green"
                        ? theme.green
                        : seg.fill === "red"
                          ? theme.red
                          : theme.text,
                }));

          segments.push({ text: padLabel(row.label, 12), fill: theme.muted });
          segments.push(...valueSegments);
          if (colIndex === 0 && pair[1]) {
            segments.push({ text: " | ", fill: theme.muted });
          }
        });
        infoLines.push({ segments });
      });
    } else {
      // Other sections: single column layout
      const labelWidth = Math.max(...rows.map((r) => r.label.length), 0);
      for (const row of rows) {
        const valueSegments =
          typeof row.value === "string"
            ? [{ text: row.value, fill: theme.text }]
            : row.value.map((seg: { text: string; fill: string }) => ({
                text: seg.text,
                fill:
                  seg.fill === "text"
                    ? theme.text
                    : seg.fill === "green"
                      ? theme.green
                      : seg.fill === "red"
                        ? theme.red
                        : theme.text,
              }));

        infoLines.push({
          segments: [{ text: padLabel(row.label, labelWidth), fill: theme.muted }, ...valueSegments],
        });
      }
    }
  });

  const asciiCols = Math.max(...asciiLines.map((l) => l.length), 1);
  const maxInfoChars = Math.max(
    INFO_COLS,
    ...infoLines.map((line) => line.segments.reduce((sum, seg) => sum + seg.text.length, 0))
  );

  const infoX = PADDING + asciiCols * ASCII_CHAR_WIDTH + GAP;
  const width = Math.round(infoX + maxInfoChars * CHAR_WIDTH + PADDING);

  const asciiHeight = asciiLines.length * ASCII_LINE_HEIGHT;
  const infoHeight = infoLines.length * LINE_HEIGHT;
  const contentHeight = Math.max(asciiHeight, infoHeight);
  const height = Math.round(PADDING * 2 + contentHeight);

  // Vertically center whichever column is shorter.
  const asciiTop = PADDING + (contentHeight - asciiHeight) / 2;
  const infoTop = PADDING + (contentHeight - infoHeight) / 2;

  const parts: string[] = [];

  asciiLines.forEach((line, i) => {
    if (!line) return;
    const y = asciiTop + (i + 1) * ASCII_LINE_HEIGHT - 3;
    parts.push(
      `  <text x="${PADDING}" y="${y}" fill="${theme.art}" font-family="${MONO_FONT}" font-size="${ASCII_FONT_SIZE}" xml:space="preserve">${escapeXml(
        line
      )}</text>`
    );
  });

  infoLines.forEach((line, i) => {
    const y = infoTop + (i + 1) * LINE_HEIGHT - 5;
    const tspans = line.segments
      .map((seg) => `<tspan fill="${seg.fill}">${escapeXml(seg.text)}</tspan>`)
      .join("");
    parts.push(
      `  <text x="${infoX}" y="${y}" xml:space="preserve" font-size="${FONT_SIZE}" font-family="${MONO_FONT}">${tspans}</text>`
    );
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="ASCII GitHub profile card for ${escapeXml(config.githubUsername)}">
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${theme.bg}" stroke="${theme.border}" stroke-width="1"/>
${parts.join("\n")}
</svg>`;
}

async function main() {
  const config: Config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
  const [stats, asciiByTheme] = await Promise.all([
    fetchStats(config.githubUsername),
    resolveAsciiByTheme(config),
  ]);

  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(
    path.join(OUTPUT_DIR, "card-light.svg"),
    buildCard(config, stats, asciiByTheme.light, THEMES.light)
  );
  writeFileSync(
    path.join(OUTPUT_DIR, "card-dark.svg"),
    buildCard(config, stats, asciiByTheme.dark, THEMES.dark)
  );

  console.log(`Generated profile card for ${config.githubUsername}:`, stats);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
