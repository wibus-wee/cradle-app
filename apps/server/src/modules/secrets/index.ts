import { Elysia, t } from 'elysia'

import { SecretsModel } from './model'
import * as Secrets from './service'

export const secrets = new Elysia({
  prefix: '/secrets',
  detail: { tags: ['secrets'] },
})
  .get('/', () => Secrets.listSecrets(), {
    detail: {
      'summary': 'List secrets',
      'x-cradle-cli': {
        command: ['secret', 'list'],
      },
    },
    response: { 200: t.Array(SecretsModel.secretMetadata) },
  })
  .post('/', ({ body }) => Secrets.saveSecret(body), {
    detail: { summary: 'Save a secret' },
    body: SecretsModel.saveBody,
    response: { 200: SecretsModel.secretMetadata },
  })
  .post('/:id/reveal', ({ params }) => ({ secret: Secrets.readSecret(params.id) }), {
    detail: {
      summary: 'Reveal a secret value',
      description: 'Returns a decrypted credential only after an explicit local user action. This endpoint is intentionally not exposed through the CLI.',
    },
    params: SecretsModel.idParams,
    response: { 200: SecretsModel.revealedSecret },
  })
  .delete('/:id', ({ params }) => {
    Secrets.removeSecret(params.id)
    return { ok: true as const }
  }, {
    detail: {
      'summary': 'Delete a secret',
      'x-cradle-cli': {
        command: ['secret', 'delete'],
      },
    },
    params: SecretsModel.idParams,
    response: { 200: t.Object({ ok: t.Literal(true) }) },
  })
  .delete('/:id/unused', ({ params }) => {
    Secrets.removeSecretIfUnused(params.id)
    return { ok: true as const }
  }, {
    detail: { summary: 'Discard a secret if no saved configuration references it' },
    params: SecretsModel.idParams,
    response: { 200: t.Object({ ok: t.Literal(true) }) },
  })
