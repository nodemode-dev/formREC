import { LightningElement, api, wire } from 'lwc'
import getEngagement from '@salesforce/apex/FormRecEngagement.getEngagement'

/** Shows what the record's people watched in FormRec and plays a recording in an iframe. */
export default class FormrecPlayer extends LightningElement {
  @api recordId
  selectedId
  failed = false
  loaded = false
  people = []

  @wire(getEngagement, { recordId: '$recordId' })
  wired({ data, error }) {
    if (error) {
      this.failed = true
      this.loaded = true
      return
    }
    if (!data) return
    this.failed = false
    this.loaded = true
    try {
      this.people = JSON.parse(data).people || []
    } catch (e) {
      this.people = []
      this.failed = true
    }
  }

  get recordings() {
    const seen = new Set()
    const out = []
    for (const person of this.people) {
      for (const r of person.recordings || []) {
        if (seen.has(r.shareId)) continue
        seen.add(r.shareId)
        out.push({ ...r, email: person.email, duration: this.formatDuration(r.durationMs), lastViewed: this.formatDate(r.lastViewedAt), selected: r.shareId === this.current })
      }
    }
    out.sort((a, b) => (a.lastViewedAt < b.lastViewedAt ? 1 : -1))
    return out
  }

  get current() {
    return this.selectedId || (this.recordings[0] && this.recordings[0].shareId)
  }

  get selected() {
    return this.recordings.find((r) => r.shareId === this.current)
  }

  get frameSrc() {
    const url = this.selected && this.selected.embedUrl
    return url && url.startsWith('https://') ? url : undefined
  }

  get hasRecordings() {
    return this.recordings.length > 0
  }

  get showEmpty() {
    return this.loaded && !this.failed && !this.hasRecordings
  }

  get totalViews() {
    return this.recordings.reduce((n, r) => n + r.views, 0)
  }

  get bestCompletion() {
    return this.recordings.reduce((m, r) => Math.max(m, r.completionPct), 0)
  }

  get lastViewed() {
    return this.recordings[0] ? this.recordings[0].lastViewed : ''
  }

  handleSelect(event) {
    this.selectedId = event.currentTarget.dataset.shareId
  }

  formatDuration(ms) {
    const s = Math.round((ms || 0) / 1000)
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  }

  formatDate(iso) {
    return iso ? new Date(iso).toLocaleString() : ''
  }
}
