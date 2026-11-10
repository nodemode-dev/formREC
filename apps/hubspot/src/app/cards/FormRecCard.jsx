import React, { useEffect, useState } from 'react'
import { Alert, Button, Divider, Flex, Link, LoadingSpinner, Select, Text, hubspot } from '@hubspot/ui-extensions'

// Must match a permittedUrls.fetch entry in ../app-hsmeta.json.
const RELAY = 'https://relay.example.com/apps/hubspot/card'

hubspot.extend(({ context, actions }) => <FormRecCard context={context} actions={actions} />)

const minutes = (ms) => `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}`

const FormRecCard = ({ context, actions }) => {
  const [data, setData] = useState(undefined)
  const [failed, setFailed] = useState(false)
  const [pick, setPick] = useState('')
  const [busy, setBusy] = useState(false)
  const objectId = context.crm.objectId
  const objectTypeId = context.crm.objectTypeId
  const query = `?objectId=${objectId}&objectTypeId=${objectTypeId}`

  useEffect(() => {
    hubspot
      .fetch(`${RELAY}${query}`, { method: 'GET', timeout: 10_000 })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((json) => {
        setData(json)
        if (json.recent.length) setPick(json.recent[0].shareId)
      })
      .catch(() => setFailed(true))
  }, [query])

  const send = async () => {
    setBusy(true)
    try {
      const res = await hubspot.fetch(RELAY + query, {
        method: 'POST',
        timeout: 10_000,
        body: { action: 'send', objectId, objectTypeId, shareId: pick },
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error)
      actions.copyTextToClipboard(json.url)
      actions.addAlert({ type: 'success', message: 'Logged a note with the link and copied the link.' })
    } catch (e) {
      actions.addAlert({ type: 'danger', message: 'The recording could not be sent.' })
    } finally {
      setBusy(false)
    }
  }

  if (failed) return <Alert title="FormRec" variant="error">The FormRec relay did not answer. Check the app's connection in FormRec Settings.</Alert>
  if (!data) return <LoadingSpinner label="Loading" />

  return (
    <Flex direction="column" gap="md">
      <Text format={{ fontWeight: 'bold' }}>Watched</Text>
      {data.watched.length === 0 ? <Text>Nobody on this record has watched a FormRec recording yet.</Text> : null}
      {data.watched.map((r) => (
        <Flex key={r.shareId} direction="column" gap="xs">
          <Link href={r.url}>{r.title}</Link>
          <Text variant="microcopy">
            {r.views} views, {r.completionPct}% watched, {minutes(r.durationMs)} long, last viewed {new Date(r.lastViewedAt).toLocaleString()}
          </Text>
        </Flex>
      ))}
      <Divider />
      <Text format={{ fontWeight: 'bold' }}>Send a recording</Text>
      {data.recent.length === 0 ? (
        <Text>No shared recordings yet. Share one in FormRec first.</Text>
      ) : (
        <Flex direction="column" gap="sm">
          <Select
            label="Recording"
            name="recording"
            value={pick}
            onChange={(v) => setPick(v)}
            options={data.recent.map((r) => ({ label: `${r.title} (${minutes(r.durationMs)})`, value: r.shareId }))}
          />
          <Button onClick={send} disabled={busy || !pick}>Send a recording</Button>
        </Flex>
      )}
    </Flex>
  )
}
