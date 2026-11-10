/**
 * Loads every feature's client module, so each registers its slots (./registry.ts) before the first view is drawn.
 * One line per feature: a feature's client work stays in web/src/features/<id>.ts (and files it adds beside it).
 */
import './studio.js'
import './effects.js'
import './annotate.js'
import './edit.js'
import './transcripts.js'
import './ai.js'
import './share.js'
import './engage.js'
import './library.js'
import './documents.js'
import './workspace.js'
import './integrations.js'
import './mail.js'
import './extension.js'
import './desktop.js'
import './agents.js'
import './runner.js'
import './phone.js'
import './tunnel.js'
import './relay.js'
