import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerTerminal } from '../../../src/features/remote/discovery.js'
import { DeviceStore } from '../../../src/features/remote/devices.js'
import { DeviceAccess } from '../../../src/features/remote/pairing.js'
import { listenRemote } from '../../../src/features/remote/server.js'
import { phoneWorkspace } from '../../../src/features/remote/workspace.js'
import { pendingDevice } from '../../helpers/remote-device.js'

test('only the selected shared session exposes paged authored prompts, including beyond the live tail',async()=>{
  const home=mkdtempSync(join(tmpdir(),'remote-prompts-')), scope='fixture'
  const host={snapshot(){throw Error('no live snapshot needed')},act(){}}
  const badge=()=>({session:'session-one',workspace:'demo',title:'demo',phase:'idle' as const})
  const bus=registerTerminal(home,host,badge), peer=registerTerminal(home,host,badge)
  bus.share(scope); peer.share(scope)
  let reads=0, revoke=false
  const access=new DeviceAccess(new DeviceStore(home),()=>{})
  const workspace=phoneWorkspace(bus,{listSessions:async()=>[],listSessionsWithText:async()=>[],deleteSession:async()=>true,async loadTranscript(id){
    expect(id).toBe('session-one'); reads++; if(revoke) peer.share(null)
    return [{type:'user',text:'cleared'},{type:'marker',kind:'clear'},...Array.from({length:75},(_,i)=>({type:'user',text:`prompt ${i}`})),
      {type:'user',text:'private model input',display_parts:[{kind:'notice',text:'not a prompt'},{kind:'user',text:'authored'}]},
      {type:'assistant',text:'not a prompt'},{type:'user',text:'The conversation history before this was compacted.'}]
  }},home,home,scope)
  const server=listenRemote(host,access,{workspace})
  try {
    const url=server.address+'/prompts?session=session-one', target={'x-evot-terminal':peer.id}
    const get=(url:string,headers:Record<string,string>)=>fetch(url,{headers})
    expect((await get(url,target)).status).toBe(401)
    const device=await pendingDevice(server.address); access.approve(device.code)
    const headers={...target,authorization:'Bearer '+(await device.poll()).token}
    expect((await get(url.replace('session-one','other-session'),headers)).status).toBe(409)
    expect((await get(url+'&before=-1',headers)).status).toBe(400); expect(reads).toBe(0)
    const recent=await (await get(url,headers)).json(); expect(recent.prompts).toHaveLength(32); expect(recent.prompts.at(-1)).toBe('authored')
    const middle=await (await get(url+'&before='+recent.before,headers)).json()
    const first=await (await get(url+'&before='+middle.before,headers)).json(); expect(first.before).toBe(0)
    expect([...first.prompts,...middle.prompts,...recent.prompts]).toEqual([...Array.from({length:75},(_,i)=>`prompt ${i}`),'authored'])
    revoke=true; expect((await get(url,headers)).status).toBe(409); expect((await get(url,headers)).status).toBe(409); expect(reads).toBe(4)
  } finally {server.close();peer.close();bus.close();rmSync(home,{recursive:true,force:true})}
})
