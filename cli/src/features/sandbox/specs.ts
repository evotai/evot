import type { AskUserParams, AskUserAnswer } from '../host-tools.js'
import type { BoxRequest } from './client.js'
import { resources, validName } from './machines.js'

type Image = { name: string; cpu: number; memory: number; available: boolean; disks: number[] }
function isImage(i: Image | null): i is Image {
  return !!i && validName(i.name) && Number.isSafeInteger(i.cpu) && i.cpu > 0 && Number.isSafeInteger(i.memory) && i.memory > 0 && typeof i.available === 'boolean' && Array.isArray(i.disks) && i.disks.length > 0 && i.disks.every(d => Number.isSafeInteger(d) && d > 0)
}

/** Step 2 of creation: one choice per image, with its largest published disk.
 *  Smaller disks are not offered. Locked images are named but not offered. */
export async function chooseSpec(api: BoxRequest, ask: (p: AskUserParams) => Promise<AskUserAnswer[] | null>, active: () => boolean) {
  const res: unknown = await api('/api/v1/images')
  const images: unknown = Array.isArray(res) ? res : (res as { images?: unknown } | null)?.images
  if (!Array.isArray(images) || !images.every(isImage)) throw Error('Box did not return an authorized image catalog.')
  const allowed = images.filter(i => i.available)
  if (!allowed.length) throw Error('All official images are locked. Ask your admin for access.')
  const locked = images.filter(i => !i.available).map(i => i.name)
  const specs = allowed.map(image => {
    const disk = Math.max(...image.disks)
    return { image, disk, label: `${image.name} · ${disk} GiB` }
  })
  if (!active()) return null
  const answers = await ask({ questions: [{
    header: 'Spec',
    question: `Choose a spec.${locked.length ? ' Locked: ' + locked.join(', ') : ''}`,
    options: specs.map(s => ({ label: s.label, description: resources({ ...s.image, disk: s.disk }) })),
  }] })
  const spec = specs.find(s => s.label === answers?.[0]?.answer)
  return active() && spec ? { image: spec.image, disk: spec.disk } : null
}
