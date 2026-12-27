/** PROTOTYPE (#1030): the versions compared, one process each. */
export const servers = [
  { mode: "off", port: 4101, probePort: 4201 },
  { mode: "full", port: 4102, probePort: 4202 },
  { mode: "split", port: 4103, probePort: 4203 },
  { mode: "top", port: 4104, probePort: 4204 },
  { mode: "late", port: 4105, probePort: 4205 },
  { mode: "hold", port: 4106, probePort: 4206 }
] as const;

export const dossiers = {
  small: "/dossiers/eu/silvermoon/protosmall",
  large: "/dossiers/eu/silvermoon/protolarge",
  huge: "/dossiers/eu/silvermoon/protohuge"
} as const;

export const visitor = { "x-real-ip": "127.0.0.1" };
export const opening = { ...visitor, "sec-fetch-dest": "document" };
