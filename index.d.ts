import type { IncomingMessage, ServerResponse } from 'node:http';

export interface CopyEdit { from: string; to: string }

export interface PublishResult {
  /** Pull request URL. */
  url: string;
  number: number;
  branch: string;
  /** true = merged now, 'auto' = GitHub merges it once checks/reviews pass, false = left open. */
  merged: boolean | 'auto';
}

export interface GitHubOptions {
  /** "owner/name" of the repo holding the app's source. */
  repo: string;
  /** GitHub token with Contents + Pull requests read/write on `repo`. Keep it server-side. */
  token: string;
  /** Branch to edit and PR into. Default: the repo's default branch. */
  base?: string;
  /** Only search files under these path prefixes, e.g. ['src/', 'locales/']. Default: whole repo. */
  include?: string[];
  /** 'auto' (default) merges as soon as repo rules allow, 'direct' merges now, false only opens the PR. */
  merge?: 'auto' | 'direct' | false;
  mergeMethod?: 'squash' | 'merge' | 'rebase';
  /** Default 'copyiest/'. */
  branchPrefix?: string;
}

export interface CopyiestOptions<Req> extends GitHubOptions {
  /** Return true if this request's user may edit copy. Required. */
  authorize(req: Req): boolean | Promise<boolean>;
  /** URL prefix for the client script and publish endpoint. Default '/copyiest'. */
  path?: string;
}

export class CopyiestError extends Error {
  status: number;
  details?: { from: string; error: string }[];
}

/** Node / Express / Connect middleware. Serves `${path}/client.js` and `POST ${path}/publish`. */
export function copyiest(
  opts: CopyiestOptions<IncomingMessage>,
): (req: IncomingMessage, res: ServerResponse, next?: () => void) => Promise<void>;
export default copyiest;

/** Fetch-API handler for Next.js route handlers, Hono, Bun, Deno, Remix. */
export function copyiestFetch(opts: CopyiestOptions<Request>): (request: Request) => Promise<Response>;

/** Commit → branch → PR → merge, without the HTTP layer. */
export function publish(opts: GitHubOptions & { edits: CopyEdit[]; author?: string }): Promise<PublishResult>;

/** Pure: apply edits to Map<path, text>, returns changed files. Throws CopyiestError(422). */
export function applyEdits(files: Map<string, string>, edits: CopyEdit[]): Map<string, string>;
export function pattern(text: string): RegExp;
export function untar(buf: Buffer): Map<string, { data: Buffer; mode: '100644' | '100755' }>;
