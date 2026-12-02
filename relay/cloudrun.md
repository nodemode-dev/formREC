# Run a relay on Cloud Run

This puts a FormREC relay behind a Google-managed https address, with the relay's data on a Cloud Storage bucket. See
[docs/relay.md](../docs/relay.md) for what a relay is and what it holds.

Every flag below was checked against Google's documentation on 2026-11-10:

- Cloud Storage volume mounts: https://docs.cloud.google.com/run/docs/configuring/services/cloud-storage-volume-mounts
- Secrets: https://docs.cloud.google.com/run/docs/configuring/services/secrets
- Quotas and limits: https://docs.cloud.google.com/run/quotas

## 1. Build the image

From the repository root:

```sh
PROJECT=my-project
REGION=us-central1
gcloud artifacts repositories create formrec --repository-format=docker --location=$REGION --project=$PROJECT
IMAGE=$REGION-docker.pkg.dev/$PROJECT/formrec/relay:0.5.0
gcloud auth configure-docker $REGION-docker.pkg.dev
docker build -f relay/Dockerfile -t $IMAGE .
docker push $IMAGE
```

## 2. Make the bucket and the seal key

```sh
BUCKET=$PROJECT-formrec-relay
gcloud storage buckets create gs://$BUCKET --location=$REGION --project=$PROJECT
openssl rand -base64 32 | gcloud secrets create formrec-relay-seal-key --data-file=- --project=$PROJECT
```

Keep a copy of the seal key somewhere safe. Media sealed with it cannot be read without it. Skip the seal key if you
do not want media sealed at rest; the bucket is still private.

A service account for the relay needs to read and write the bucket and read the secret:

```sh
gcloud iam service-accounts create formrec-relay --project=$PROJECT
SA=formrec-relay@$PROJECT.iam.gserviceaccount.com
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=roles/storage.objectUser
gcloud secrets add-iam-policy-binding formrec-relay-seal-key --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor --project=$PROJECT
```

(`roles/storage.objectUser` is the role Google lists for a service that writes to a mounted bucket;
`roles/secretmanager.secretAccessor` is the role it lists for reading a secret.)

## 3. Deploy

```sh
gcloud run deploy formrec-relay \
  --project=$PROJECT --region=$REGION \
  --image $IMAGE \
  --service-account=$SA \
  --allow-unauthenticated \
  --port=8780 \
  --max-instances=1 \
  --add-volume=name=data,type=cloud-storage,bucket=$BUCKET \
  --add-volume-mount=volume=data,mount-path=/data \
  --set-env-vars=FORMREC_RELAY_DATA=/data,FORMREC_RELAY_TRUST_PROXY=1 \
  --update-secrets=FORMREC_RELAY_SEAL_KEY=formrec-relay-seal-key:1
```

Notes on the flags:

- `--add-volume` and `--add-volume-mount` are the two-part form Google documents. The one-step
  `--add-volume mount-path=/data,type=cloud-storage,bucket=...` also works for a single container. Volume mounts need the
  second-generation execution environment, which Cloud Run picks automatically.
- `--allow-unauthenticated` is right: share links are public by design. Everything that changes data needs a signed
  request from an enrolled FormREC, and the relay checks that itself. If your organization blocks
  `--allow-unauthenticated` by policy, the relay cannot serve viewers.
- `--update-secrets` is the flag Google's page shows for `gcloud run deploy`. It pins secret version `1`, as Google recommends
  over `latest`, because environment variables are read once when an instance starts.
- `--max-instances=1` keeps one process in charge of the files. The relay keeps its replay cache and its change journal
  in one process and does not coordinate between instances.
- `FORMREC_RELAY_TRUST_PROXY=1` is correct here because Cloud Run's front end is the only way in and sets
  `X-Forwarded-For`. Leave it off anywhere a viewer can reach the relay without a proxy.

Cloud Run gives the service an address like `https://formrec-relay-xxxx-uc.a.run.app`. Set it (or your own domain, mapped
in Cloud Run) as the relay's public address and redeploy:

```sh
URL=$(gcloud run services describe formrec-relay --region=$REGION --project=$PROJECT --format='value(status.url)')
gcloud run services update formrec-relay --region=$REGION --project=$PROJECT --update-env-vars=FORMREC_RELAY_URL=$URL
```

## 4. Enroll FormREC

The first start prints a single-use enrollment code, good for 24 hours, in the service logs:

```sh
gcloud run services logs read formrec-relay --region=$REGION --project=$PROJECT --limit=50 | grep "enrollment code"
```

Paste the address and the code into FormREC, Settings, Relay. If the code has expired, run `formrec relay enroll`
against the same data folder (for example from a Cloud Run job that mounts the same bucket at `/data`).

## Things to know

- **The 32 MiB request limit.** Cloud Run limits a request to 32 MiB when the container speaks HTTP/1
  (https://docs.cloud.google.com/run/quotas: "Limit applies if using HTTP/1 server"). The relay's server speaks HTTP/1, so
  FormREC uploads every file in 16 MiB chunks (`PUT ...?offset=N`), each checked against its own hash, and the whole file is
  checked again at publish. A recording of any size gets through.
- **Cloud Storage is not a disk.** A bucket mounted through Cloud Storage FUSE writes an object when a file is closed and
  is slower than local disk for many small files. The relay stages chunks in `/data/relay/staging` and moves them with
  renames, which works, but if publishing feels slow or you need strict file semantics, use the VPS route in
  [vps.md](vps.md) instead.
- **Cold starts.** With the default of zero minimum instances, the first request after a quiet period waits for the container.
  `--min-instances=1` avoids that for a small cost.
- **Backups.** Turn on object versioning on the bucket. The computer is the source of truth for recordings, so the thing worth
  protecting on the relay is what viewers did since FormREC last synced, plus the keys in `/data/relay/auth.json`.
