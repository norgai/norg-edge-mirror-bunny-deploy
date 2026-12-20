/**
 * Agent search: GET and QUERY /.well-known/search, origin first.
 *
 * @description The customer's own 200 non-HTML reply wins; NORG answers only on
 * a miss. NORG's API records the one visit, so nothing is reported from here.
 * The request and reply shapes follow content-craft's
 * workers/lib/agent-search.mjs; the differences are that this router
 * authenticates with its site credentials and holds no crawler token.
 */

import { MIRROR_FETCH_TIMEOUT_MS } from "../../../core/constants.mjs";
import { classifyAgent } from "../../../core/agent.js";
import { binding, controlHeaders } from "../../../core/config.js";
import { encodeDocument } from "../../../core/visit.js";

import { PASSTHROUGH, fetchOrigin } from "./origin.js";
import { clientIp } from "./request.js";

const SEARCH_PATH = "/.well-known/search";
const SEARCH_METHODS = new Set(["GET", "QUERY"]);
const UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * Is this an agent search request?
 *
 * @param {string} method Request method.
 * @param {URL} url Visitor-facing URL.
 * @returns {boolean} True for GET or QUERY on the search path.
 */
export function isSearchRequest(method, url) {
  return url.pathname === SEARCH_PATH && SEARCH_METHODS.has(method);
}

/**
 * The API URL for one search. The site is always the host the request arrived
 * on: a caller's own `host` parameter is dropped.
 *
 * @param {Object} env Install config.
 * @param {URL} url Visitor-facing URL.
 * @returns {string} Upstream URL.
 */
function upstreamUrl(env, url) {
  const upstream = new URL(`${binding(env, "NORG_API_URL")}/api/v1/public/agent-search`);
  for (const [name, value] of url.searchParams) {
    if (name.toLowerCase() !== "host") upstream.searchParams.append(name, value);
  }
  upstream.searchParams.set("host", url.hostname);
  return upstream.toString();
}

/**
 * Fresh upstream headers: site credentials, the visitor, and the caller's
 * User-Agent and Content-Type. Cookies and Authorization never leave.
 *
 * @param {Request} originRequest Origin-pointed request.
 * @param {Object} env Install config.
 * @param {Object} feed Authenticated feed.
 * @returns {Headers} Upstream request headers.
 */
function upstreamHeaders(originRequest, env, feed) {
  const headers = new Headers(controlHeaders(env));
  headers.delete("Content-Type");
  const userAgent = originRequest.headers.get("user-agent") || "";
  const { is_ai_bot, bot_name, company, purpose } = classifyAgent(userAgent, feed.patterns);
  headers.set(
    "X-Norg-Visit",
    encodeDocument({
      is_ai_bot,
      bot_name,
      company,
      purpose,
      client_ip: clientIp(originRequest) || null,
      ip_country: originRequest.headers.get("cdn-requestcountrycode"),
    }),
  );
  if (userAgent) headers.set("User-Agent", userAgent);
  const contentType = originRequest.headers.get("content-type");
  if (originRequest.method === "QUERY" && contentType) headers.set("Content-Type", contentType);
  return headers;
}

/**
 * Reply headers for every answer NORG gives: tagged and never cached.
 *
 * @param {?Headers} upstream API reply headers, or null when unreachable.
 * @returns {Headers} Reply headers.
 */
function replyHeaders(upstream) {
  const headers = new Headers({
    "X-Norg-Edge": "search",
    "Cache-Control": "private, no-store",
    "CDN-Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  for (const name of ["Content-Type", "Retry-After"]) {
    const value = upstream?.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

/**
 * Ask NORG's public agent search, keeping its status.
 *
 * @param {Request} originRequest Origin-pointed request.
 * @param {Object} env Install config.
 * @param {URL} url Visitor-facing URL.
 * @param {Object} feed Authenticated feed.
 * @param {ArrayBuffer|undefined} body QUERY body.
 * @returns {Promise<Response>} The API's answer, or a 503 when unreachable.
 */
async function askNorg(originRequest, env, url, feed, body) {
  try {
    const upstream = await fetch(upstreamUrl(env, url), {
      method: originRequest.method,
      headers: upstreamHeaders(originRequest, env, feed),
      body,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: replyHeaders(upstream.headers),
    });
  } catch (e) {
    console.error("norg edge agent search failed", e);
    const headers = replyHeaders(null);
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("Search is unavailable", { status: 503, headers });
  }
}

/**
 * Serve an agent search origin-first.
 *
 * The body is read from a clone, so the original request can still be handed to
 * Bunny if the entry point's watchdog fires.
 *
 * @param {Request} originRequest Origin-pointed request.
 * @param {Object} env Install config.
 * @param {URL} url Visitor-facing URL.
 * @param {Object} feed Authenticated feed.
 * @returns {Promise<Response|Object>} Response, or PASSTHROUGH.
 */
export async function serveAgentSearch(originRequest, env, url, feed) {
  if (!feed.entitled || !feed.agentSearchEnabled) return PASSTHROUGH;
  const body =
    originRequest.method === "QUERY" ? await originRequest.clone().arrayBuffer() : undefined;
  const origin = await fetchOrigin(originRequest, MIRROR_FETCH_TIMEOUT_MS, body);
  // An HTML 200 is a SPA catch-all, not a search answer.
  const contentType = origin?.headers.get("content-type") || "";
  if (origin?.status === 200 && !/text\/html/i.test(contentType)) return origin;
  return askNorg(originRequest, env, url, feed, body);
}
