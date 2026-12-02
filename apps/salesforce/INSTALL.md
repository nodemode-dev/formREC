# FormREC for Salesforce

Shows what the people on a Lead, Contact, Opportunity or Account watched in FormREC (views, completion, last viewed, and a player), and logs a completed Task ("Watched <title> (NN%)") on the matching Lead or Contact when a viewer identified by email watches.

You need the Salesforce CLI (`sf`), a FormREC relay reachable over HTTPS, and a Salesforce org on an edition with API access (Enterprise, Unlimited, Developer).

## 1. Point the metadata at your relay

Replace `https://relay.example.com` with your relay's origin in two files:

- `force-app/main/default/cspTrustedSites/FormRec_Relay.cspTrustedSite-meta.xml` (allows the iframe: frame-src)
- `force-app/main/default/namedCredentials/FormRec_Relay.namedCredential-meta.xml` (the Apex callout address)

## 2. Deploy

```
cd apps/salesforce
sf org login web --alias formrec-org
sf project deploy start --source-dir force-app --target-org formrec-org
```

## 3. Finish the credential in Setup

1. Setup, Named Credentials, External Credentials, "FormREC Relay" (API name `FormRec_Relay`): on the principal "FormRecPrincipal" add an authentication parameter named `Secret` and enter a long random value (this is the shared secret).
2. Assign the permission set "FormREC Player" (API name `FormRec_Player`) to the users who see the component.
3. Enter the same value in FormREC, Settings, Salesforce, "Shared secret for the Lightning component".

## 4. Add the component

Open a Lead, Contact, Opportunity or Account record, Edit Page, drag "FormREC Player" onto the page, save and activate.

## 5. Connect the Task logging

1. Setup, App Manager, New External Client App (or Connected App): enable OAuth, callback URL `https://<your relay>/apps/salesforce/callback`, scopes "Manage user data via APIs (api)" and "Perform requests at any time (refresh_token, offline_access)", enable PKCE (Require Proof Key for Code Exchange), keep "Require Secret for Web Server Flow".
2. In FormREC, Settings, Salesforce: enter the consumer key and secret (and the login URL if you use a sandbox or My Domain).
3. Open `https://<your relay>/apps/salesforce/connect` and approve.

The connected user needs Create on Task and Read on Contact and Lead.

Upgrading from before 0.11.0: only the labels changed (FormRec to FormREC). The API names (`FormRec_Relay`, `FormRec_Player`, `FormRecPrincipal`, `FormRecEngagement`, `formrecPlayer`) are the same, so a deploy updates the labels in place and keeps the secret, the assignments and the page placements.
