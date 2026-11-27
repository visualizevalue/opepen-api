import { test } from '@japa/runner'
import Database from '@ioc:Adonis/Lucid/Database'
import { randomBytes, randomUUID } from 'node:crypto'

const randomAddress = () => '0x' + randomBytes(20).toString('hex')
const artistA = randomAddress()
const artistB = randomAddress()

test.group('Set participation API', (group) => {
  const submission = randomUUID()
  const empty = randomUUID()
  const detail = `/v1/set-submissions/${submission}`
  const list = `${detail}/participation`
  const timestamp = '2026-01-01T00:00:00Z'
  let ids: number[]

  group.setup(async () => {
    await Database.beginGlobalTransaction()
    await Database.table('accounts').multiInsert([{ address: artistA }, { address: artistB }])
    const [set, other] = await Database.table('set_submissions')
      .multiInsert([
        { uuid: submission, creator: artistA, name: 'Participation fixture' },
        { uuid: empty, creator: artistA, name: 'Empty fixture' },
      ])
      .returning('id')
    const [image] = await Database.table('images')
      .insert({ uuid: randomUUID(), creator: artistA, type: 'png' })
      .returning('id')

    const rows = await Database.table('participation_images')
      .multiInsert(
        [
          { creator_address: artistA, deleted_at: null, set_submission_id: set.id },
          { creator_address: artistB, deleted_at: null, set_submission_id: set.id },
          { creator_address: artistA, deleted_at: null, set_submission_id: set.id },
          { creator_address: artistB, deleted_at: timestamp, set_submission_id: set.id },
          { creator_address: artistA, deleted_at: timestamp, set_submission_id: other.id },
        ].map((row) => ({ ...row, image_id: image.id, created_at: timestamp })),
      )
      .returning('id')
    ids = rows.map((row) => row.id)
  })

  group.teardown(async () => Database.rollbackGlobalTransaction())

  test('preserves the legacy embed and allows a lightweight response', async ({
    client,
    assert,
  }) => {
    const legacy = await client.get(detail)
    legacy.assertStatus(200)
    assert.deepEqual(
      legacy.body().participationImages.map((row) => row.id),
      [ids[2], ids[1], ids[0]],
    )

    const light = await client.get(`${detail}?excludes[]=participationImages`)
    light.assertStatus(200)
    assert.notProperty(light.body(), 'participationImages')

    const explicit = await client.get(`${detail}?includes[]=participationImages`)
    explicit.assertStatus(200)
    assert.lengthOf(explicit.body().participationImages, 3)
  })

  test('keeps tied timestamps stable across pages and loads artwork and creator', async ({
    client,
    assert,
  }) => {
    const first = await client.get(`${list}?limit=2`)
    const second = await client.get(first.body().meta.next_page_url)
    first.assertStatus(200)
    second.assertStatus(200)
    assert.equal(first.body().meta.total, 3)
    const rows = [...first.body().data, ...second.body().data]
    assert.deepEqual(
      rows.map((row) => row.id),
      [ids[2], ids[1], ids[0]],
    )
    assert.equal(rows[0].creator.address, artistA)
    assert.property(rows[0].creator, 'pfp')
    assert.equal(rows[0].image.type, 'png')
  })

  test('filters by artist, counts active rows, and returns empty and missing sets', async ({
    client,
    assert,
  }) => {
    const artist = await client.get(
      `${list}?filter[creatorAddress]=${artistA.toUpperCase()}&sort=createdAt&limit=1`,
    )
    artist.assertStatus(200)
    assert.equal(artist.body().meta.total, 2)
    const next = await client.get(artist.body().meta.next_page_url)
    next.assertStatus(200)
    assert.deepEqual(
      [...artist.body().data, ...next.body().data].map((row) => row.id),
      [ids[0], ids[2]],
    )

    const stats = await client.get(`${detail}/participation-stats`)
    stats.assertStatus(200)
    assert.deepEqual(stats.body(), { contributions: 3, contributors: 2 })

    const emptyStats = await client.get(`/v1/set-submissions/${empty}/participation-stats`)
    emptyStats.assertStatus(200)
    assert.deepEqual(emptyStats.body(), { contributions: 0, contributors: 0 })
    const emptyList = await client.get(`/v1/set-submissions/${empty}/participation`)
    emptyList.assertStatus(200)
    assert.deepEqual(emptyList.body().data, [])

    const missing = await client.get(`/v1/set-submissions/${randomUUID()}/participation`)
    missing.assertStatus(404)
  })

  test('rejects invalid pagination, filters and sorting', async ({ client }) => {
    for (const query of [
      'limit=101',
      'limit=0',
      'page=-1',
      'page=1.5',
      'page[]=1',
      'sort=random',
      'sort[]=createdAt',
      'filter[anything]=1',
      'filter[creatorAddress]=invalid',
    ]) {
      const response = await client.get(`${list}?${query}`)
      response.assertStatus(400)
    }
  })
})
