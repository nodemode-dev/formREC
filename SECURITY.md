# Security policy

## Supported versions

Security fixes go into the newest release. Please update before reporting, and
check whether the problem is still there.

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Anything older | No |

## Reporting a vulnerability

**Do not open a public issue for a security problem.** Use GitHub's private
reporting instead: on the repository's **Security** tab, choose **Report a
vulnerability**. Include what you found, the steps to reproduce it, the version and
platform, and what an attacker could do with it.

You can expect an acknowledgement within a week. We will keep you informed while it
is fixed and credit you in the release notes, unless you would rather not be named.

## What counts

FormREC runs on your own machine, so the things that matter most are the ways
something outside it could get in:

- **The server** listens on 127.0.0.1 only (port 8770 from the command line, 8772 in
  the desktop app) and answers only loopback host names. Anything that makes it
  reachable from another machine, lets a web page on another origin drive it, or
  reaches an `/api` route without the run's token.
- **Guests on this network**: the guest listener is the one thing on the network
  (HTTPS, port 8771, on only while guests are turned on). Anything that makes it serve
  more than the guest page and the guest API, lets a guest write another guest's
  tracks or a track outside the room's current session, or lets a device that has not
  paired with the six-digit code in.
- **Share links, the tunnel and the relay**: opening a recording without its link,
  doing more than a link's privacy setting allows (password, people, domain, expiry,
  email gate), reaching the library or the API through a public share server (which
  answers the share routes only), getting past the relay's enrollment, signed
  requests or sign-in, or reading what a relay seals at rest.
- **Agents and the MCP server**: an agent reaching more than it was given. The
  `/mcp` endpoint takes a bearer token; a link an agent hands out opens one recording's
  player and nothing else, never carries the app's own token, and stops working when the
  person rotates player links; the relay's bridge never hands out the app's own token
  and offers only the tools the person chose.
- **Code anchors and walkthroughs** are untrusted input from agents and people:
  reading a file outside the codebases FormREC was given (through a symlink as well),
  or showing a secret-looking file (`.env`, keys, credentials, `.git/`, `.ssh/`,
  `.aws/`). The headless recorder opens http and https only.
- **Provider and stream keys**: the keys kept for AI providers, mail, integrations and
  single sign-on, and a live stream's key (which is held in memory only and never in a
  command line, an environment or a log): anything that leaks them.
- **Recordings and files**: a recording is private (folders 0700, files 0600) and a
  saved one is never overwritten by an upload. Anything that reads or overwrites
  another recording, or importing a recording, package or archive in a way that writes
  outside where it should.
- **Inbound requests from other products** (webhooks, SSO assertions, SCIM, the
  integrations): anything that gets a body trusted before it was verified.

Bugs that need someone to already control your machine, or to run a modified build
of FormREC, are ordinary bugs: please open an issue for those.
