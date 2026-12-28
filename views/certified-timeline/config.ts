import { timelineParams } from '../../src/lexicons/org/hypercerts/view/certifiedTimeline.defs.js'
import { eventFeed, type EventRow } from '../../src/views/event-feed.js'
import { validAtUri, validDid } from '../../src/views/refs.js'
import type {
  ViewFeedFactoryOptions,
  ViewSqlRuntime,
} from '../../src/views/sql-feed.js'

export const createViewFeed = (
  runtime: ViewSqlRuntime<EventRow>,
  _options: ViewFeedFactoryOptions,
) =>
  eventFeed(runtime, {
    id: 'certified-timeline',
    description:
      'Events about an activity or a project and its constituent activities.',
    query: new URL('./query.sql', import.meta.url),
    schema: timelineParams,
    paramsType: timelineParams.$type,
    scope: {
      name: 'subject',
      description: 'Project or activity AT-URI.',
      valid: (value) =>
        validAtUri(value) !== undefined &&
        validDid(value.split('/')[2]) !== undefined &&
        /^at:\/\/[^/]+\/org\.hypercerts\.(collection|claim\.activity)\/[^/]+$/.test(
          value,
        ),
    },
    supportedKinds: [
      'project',
      'activity',
      'update',
      'attachment',
      'evaluation',
      'measurement',
      'badge',
      'badge-unanswered',
      'gift-received',
    ],
  })
