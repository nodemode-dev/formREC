# oEmbed for FormRec links

FormRec share links (`/v/<shareId>`) and player links (`/e/<shareId>`) answer oEmbed 1.0 (https://oembed.com/): the
share server answers `GET /oembed?url=<link>&format=json|xml&maxwidth=&maxheight=` with a `video` response whose
`html` is an iframe of the player, and every share page advertises the endpoint with
`<link rel="alternate" type="application/json+oembed">` and `type="text/xml+oembed"`, and carries Open Graph video tags
(`og:video`, `og:video:url`, `og:video:secure_url`, `og:video:type` text/html, `og:video:width`, `og:video:height`)
and `twitter:player` (https://ogp.me/). Nothing needs installing for a link to embed where a service discovers
providers by the page's tags (Slack, Discord, Iframely, Embedly, WordPress, Ghost, Medium and others do): paste
the link. form.md reads only the Open Graph text and picture tags (see `apps/formmd/README.md`): a link on its own line
in a form.md page is a bookmark card, not a player.

Which links embed depends on the share:

- A share whose previews are allowed (link shares, or every share when Settings, Policies, Previews is "all") answers
  with its title, the player and a thumbnail.
- A password or people share, or an expired or closed one, answers `401` to oEmbed ("link to it, do not embed it",
  oEmbed section 2.3.5), and its page carries no picture, no real title and no video tags.
- The link must be reachable from the internet: use a relay, or the tunnel, as the public address (Settings, Sharing).
  A link to this computer or the local network cannot be fetched by the service.

## Listing the relay in the public providers registry (optional)

Discovery makes this unnecessary, but consumers that do not fetch pages (some editors, Embedly and Iframely when
they prefer a known provider) read the registry at https://oembed.com/providers.json, which comes from the
`providers/*.yml` files of https://github.com/iamcal/oembed (the repository oembed.com links to for changes).

1. Pick the hostname your relay answers at and replace `share.example.com` in `providers.json` here, in all four
   places. The scheme list uses the relay's URL scheme: share pages at `/v/*`, players at `/e/*`, the endpoint at
   `/oembed`. A tunnel's hostname changes, so list only a stable relay hostname.
2. Fork https://github.com/iamcal/oembed, add `providers/formrec-<your-name>.yml` with the same content in the
   registry's YAML form, and open a pull request:

   ```yaml
   ---
   - provider_name: FormRec
     provider_url: https://share.example.com
     endpoints:
     - schemes:
       - https://share.example.com/v/*
       - https://share.example.com/e/*
       url: https://share.example.com/oembed
       discovery: true
       formats:
       - json
       - xml
   ...
   ```

   The pull request is reviewed by the registry's maintainers; the registry says discovery is preferred and lists
   about 400 providers, so an installation hosted for one person may be declined. That is fine: discovery still works.
3. Iframely finds oEmbed providers from the page tags. To ask Iframely to support a domain it misses, use its request
   form (https://iframely.com/qa/request) or write to support@iframely.com, with a public share link as the example.
   Embedly reads the same tags.

Check it works before asking anyone:

    curl 'https://share.example.com/oembed?format=json&url=https%3A%2F%2Fshare.example.com%2Fv%2F<shareId>'
    curl 'https://share.example.com/oembed?format=xml&maxwidth=480&url=...'

Nothing here is submitted for you; the registry pull request and Iframely's form are yours to send.
