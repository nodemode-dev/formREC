/**
 * The team library's registrations: the Team view at #/library/team, the team player at #/team/<id>, and Settings,
 * Team library (which team spaces this computer follows, the last sync, the conflicts waiting). The view code is in
 * ../teamsync.ts; the link to Team sits in the library's rail next to the spaces.
 */
import { icon } from '../view-kit.js'
import { teamPlayer, teamSettings, teamView } from '../teamsync.js'
import { settingsSections, viewRoutes } from './registry.js'

viewRoutes.add({ id: 'team-library', pattern: /^\/library\/team$/, title: 'Team', view: () => teamView() })
viewRoutes.add({ id: 'team-player', pattern: /^\/team\/([a-z0-9][a-z0-9-]{0,80})$/, title: 'Team', view: (m) => teamPlayer(m[1]!) })
settingsSections.add({ id: 'team-library', title: 'Team library', order: 410, icon: () => icon('users', 16), render: teamSettings })
