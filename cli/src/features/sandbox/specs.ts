import type { AskUserParams, AskUserAnswer } from '../host-tools.js'
import type { BoxRequest } from './client.js'
import { validName } from './machines.js'

type Image = { name: string; cpu: number; memory: number; available: boolean; disks: number[] }
function isImage(i: Image | null): i is Image {
  return !!i && validName(i.name) && Number.isSafeInteger(i.cpu) && i.cpu > 0 && Number.isSafeInteger(i.memory) && i.memory > 0 && typeof i.available === 'boolean' && Array.isArray(i.disks) && i.disks.length > 0 && i.disks.every(d => Number.isSafeInteger(d) && d > 0)
}

export async function chooseSpec(api: BoxRequest, ask: (p: AskUserParams) => Promise<AskUserAnswer[] | null>, active: () => boolean) {
  const images: unknown = await api('/api/images')
  if (!Array.isArray(images) || !images.every(isImage)) throw Error('Box did not return an authorized image catalog.')
  const allowed = images.filter(i => i.available)
  if (!allowed.length) throw Error('All official images are locked. Ask your admin for access.')
  const locked = images.filter(i => !i.available).map(i => i.name)
  if (!active()) return null
  const answers = await ask({ questions: [
    { header: 'Image', question: `Choose an official image.${locked.length ? ' Locked: ' + locked.join(', ') : ''}`, options: allowed.map(i => ({ label: i.name, description: `${i.cpu} vCPU · ${i.memory} MiB RAM` })) },
  ] })
  const image = allowed.find(i => i.name === answers?.[0]?.answer)
  if (!active() || !image) return null
  const choice = image.disks.length === 1 ? `${image.disks[0]} GiB` : (await ask({ questions: [{ header: 'Disk', question: `Choose a disk size for ${image.name}.`, options: image.disks.map(d => ({ label: `${d} GiB`, description: `${image.name} disk variant` })) }] }))?.[0]?.answer
  const disk = image.disks.find(d => `${d} GiB` === choice)
  return active() && disk ? { image, disk } : null
}
