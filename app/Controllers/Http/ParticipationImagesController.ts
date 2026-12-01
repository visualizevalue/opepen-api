import type { HttpContextContract } from '@ioc:Adonis/Core/HttpContext'
import Database from '@ioc:Adonis/Lucid/Database'
import ParticipationImage from 'App/Models/ParticipationImage'
import SetSubmission from 'App/Models/SetSubmission'
import BaseController from './BaseController'
import Account from 'App/Models/Account'
import { isAdminAddress } from 'App/Middleware/AdminAuth'
import { DateTime } from 'luxon'
import NotAuthenticated from 'App/Exceptions/NotAuthenticated'
import NotAuthorized from 'App/Exceptions/NotAuthorized'
import BadRequest from 'App/Exceptions/BadRequest'
import Image from 'App/Models/Image'
import InvalidInput from 'App/Exceptions/InvalidInput'
import { selectedImageIds } from 'App/Helpers/coCreatorAttribution'

export default class ParticipationImagesController extends BaseController {
  /**
   * Contributions for a set, paginated.
   *
   * Filter by `filter[creatorAddress]` to page through one artist's work.
   */
  public async list({ params, request }: HttpContextContract) {
    const { page = 1, limit = 24, filter = {}, sort = '-createdAt' } = request.qs()

    const pageNumber = this.paginationNumber(page, 'page', 1_000_000)
    const pageSize = this.paginationNumber(limit, 'limit', 100)
    if (sort !== 'createdAt' && sort !== '-createdAt') {
      throw new BadRequest('sort must be createdAt or -createdAt')
    }
    if (
      !filter ||
      typeof filter !== 'object' ||
      Array.isArray(filter) ||
      Object.keys(filter).some((key) => key !== 'creatorAddress')
    ) {
      throw new BadRequest('Only filter[creatorAddress] is supported')
    }
    const address = filter.creatorAddress
    if (
      address !== undefined &&
      (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(address))
    ) {
      throw new BadRequest('filter[creatorAddress] must be an Ethereum address')
    }

    const submission = await SetSubmission.query().where('uuid', params.id).firstOrFail()
    const direction = sort === '-createdAt' ? 'desc' : 'asc'

    const query = ParticipationImage.query()
      .where('setSubmissionId', submission.id)
      .whereNull('deletedAt')
      .preload('image')
      .preload('creator', (creatorQuery) => creatorQuery.preload('pfp'))

    const creatorAddress = address?.toLowerCase()
    if (creatorAddress) query.where('creatorAddress', creatorAddress)

    const result = await query
      .orderBy('createdAt', direction)
      .orderBy('id', direction)
      .paginate(pageNumber, pageSize)

    return result.baseUrl(request.url()).queryString({
      limit: pageSize,
      sort,
      ...(creatorAddress ? { filter: { creatorAddress } } : {}),
    })
  }

  private paginationNumber(value: unknown, name: string, max: number) {
    if (
      (typeof value !== 'string' && typeof value !== 'number') ||
      !/^[1-9][0-9]*$/.test(String(value)) ||
      Number(value) > max
    ) {
      throw new BadRequest(`${name} must be a positive integer no greater than ${max}`)
    }
    return Number(value)
  }

  /** Contribution and contributor counts, so a client can size a list without fetching it. */
  public async stats({ params }: HttpContextContract) {
    const submission = await SetSubmission.query().where('uuid', params.id).firstOrFail()

    const [contributions] = await Database.from('participation_images')
      .where('set_submission_id', submission.id)
      .whereNull('deleted_at')
      .count('* as total')
      .countDistinct('creator_address as contributors')

    return {
      contributions: Number(contributions.total),
      contributors: Number(contributions.contributors),
    }
  }

  public async store({ request, session }: HttpContextContract) {
    const address = session.get('siwe')?.address?.toLowerCase()
    if (!address) throw new NotAuthenticated()

    const submissionId: string | undefined = request.input('submissionId')
    const imageIds: string[] | undefined = request.input('imageIds')

    if (!submissionId) throw new BadRequest('submissionId is missing')
    if (!imageIds?.length) throw new BadRequest('imageIds array is missing or empty')

    const submission = await SetSubmission.query().where('uuid', submissionId).firstOrFail()
    if (!submission.openForParticipation)
      throw new BadRequest('This set is not open for participation')

    await Account.firstOrCreate({ address })

    const images = await Image.query().whereIn('uuid', imageIds).where('creator', address)
    if (images.length !== imageIds.length) throw new BadRequest('At least one image not found')

    const limit = submission.maxContributionsPerContributor
    if (limit) {
      const existingCount = await ParticipationImage.query()
        .where('setSubmissionId', submission.id)
        .where('creatorAddress', address)
        .whereNull('deletedAt')
        .count('* as total')
        .then((result) => Number(result[0].$extras.total))

      if (existingCount + images.length > limit) {
        const remaining = Math.max(limit - existingCount, 0)
        throw new BadRequest(
          remaining > 0
            ? `This set allows ${limit} contribution${limit === 1 ? '' : 's'} per artist. You can submit ${remaining} more.`
            : `This set allows ${limit} contribution${limit === 1 ? '' : 's'} per artist. You have reached your limit.`,
        )
      }
    }

    const participationImages = await Promise.all(
      images.map((img) =>
        ParticipationImage.create({
          setSubmissionId: submission.id,
          imageId: img.id,
          creatorAddress: address,
        }),
      ),
    )

    await Promise.all(participationImages.map((img) => img.load('image')))

    await this.updateCounts(submission.id)

    return participationImages
  }

  public async destroy({ request, session }: HttpContextContract) {
    const address = session.get('siwe')?.address?.toLowerCase()
    if (!address) throw new NotAuthenticated()

    const { id } = request.params()
    const participationImage = await ParticipationImage.query()
      .where('id', id)
      .preload('setSubmission')
      .firstOrFail()

    const isContributor = participationImage.creatorAddress === address
    const isSetCreator = participationImage.setSubmission.creator === address
    const isAdmin = isAdminAddress(address)

    if (!isSetCreator && !isContributor && !isAdmin) {
      throw new NotAuthorized(
        'Only the set creator, the contributor, or an admin can delete participation images',
      )
    }

    await participationImage.setSubmission.load('dynamicSetImages')
    const isSelected = selectedImageIds(participationImage.setSubmission).some(
      (imageId) => imageId.toString() === participationImage.imageId.toString(),
    )

    if (isSelected) {
      throw new InvalidInput('Remove this piece from the set before deleting its contribution')
    }

    participationImage.deletedAt = DateTime.now()
    await participationImage.save()

    const submissionId = participationImage.setSubmissionId
    await this.updateCounts(submissionId)

    return { success: true }
  }

  private async updateCounts(submissionId: number) {
    const contributionsCount = await Database.from('participation_images')
      .where('set_submission_id', submissionId)
      .whereNull('deleted_at')
      .count('* as count')
      .first()

    const contributorsCount = await Database.from('participation_images')
      .where('set_submission_id', submissionId)
      .whereNull('deleted_at')
      .countDistinct('creator_address as count')
      .first()

    await SetSubmission.query()
      .where('id', submissionId)
      .update({
        contributions_count: contributionsCount?.count || 0,
        contributors_count: contributorsCount?.count || 0,
      })
  }
}
