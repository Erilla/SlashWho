/** The report code in a public Warcraft Logs report or fight URL, if any. */
export function warcraftLogsReportCode(url: string | undefined): string | null {
  return url?.match(/\/reports\/([A-Za-z0-9]+)(?:[/?#]|$)/)?.[1] ?? null;
}
