export type StudioLocation = { file: string; pointer: string };
export type StudioSubject = { kind: string; id: string };
export type StudioNode = StudioSubject & {
  recordKind?: string;
  parent: string | null;
  data: Record<string, unknown>;
  location: StudioLocation;
  deleted: boolean;
};
export type StudioEdge = {
  source: StudioSubject;
  target: StudioSubject | null;
  ref: string;
  relation: string;
  status: string;
  location: StudioLocation;
  value?: unknown;
};
export type StudioFinding = {
  id: string;
  domain?: string;
  signal?: string;
  rule: string;
  severity: string;
  confidence?: string;
  message: string;
  msg?: string;
  subject: StudioSubject;
  location: StudioLocation | null;
  deepLink?: string;
  firstSeen?: string;
  entityId?: string;
  lane?: string;
  source?: string;
  dismissed: { by?: string; at?: string; reason: string } | null;
};
export type StudioIndexData = {
  symbols: Record<string, StudioNode>;
  flags: Record<string, StudioNode>;
  edges: StudioEdge[];
  errors: { message: string }[];
  /** Loaded YAML records (studio.yaml's gameStart lives here); the B7 path model reads them. */
  records?: { kind: string; valid?: boolean; data?: Record<string, unknown> | null }[];
};
export type StudioIndex = {
  seq: string;
  truncated: boolean;
  initialized: boolean;
  findings: StudioFinding[];
  index: StudioIndexData;
};
export type StudioCard = { node: StudioNode; inbound: StudioEdge[]; outbound: StudioEdge[] };
