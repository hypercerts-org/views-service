import { profileParams } from '../../src/lexicons/org/hypercerts/view/certifiedProfile.defs.js'
import { eventFeed, type EventRow } from '../../src/views/event-feed.js'
import { isValidViewDid } from '../../src/views/params.js'
import type {
  ViewFeedFactoryOptions,
  ViewSqlRuntime,
} from '../../src/views/sql-feed.js'

export const createViewFeed = (
  runtime: ViewSqlRuntime<EventRow>,
  _options: ViewFeedFactoryOptions,
) =>
  eventFeed(runtime, {
    id: 'certified-profile',
    description:
      'Public activity of an account, including updates and incoming recognition.',
    query: new URL('./query.sql', import.meta.url),
    schema: profileParams,
    paramsType: profileParams.$type,
    scope: {
      name: 'actorDid',
      description: 'DID of the profile.',
      valid: isValidViewDid,
    },
    supportedKinds: [
      'activity',
      'project',
      'update',
      'endorsed',
      'endorsed-by',
      'badge',
      'awarded',
      'follower',
      'following',
      'project-follow',
      'gift-given',
      'gift-received',
      'gift-recorded',
    ],
  })
