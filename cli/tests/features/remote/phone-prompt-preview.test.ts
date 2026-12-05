import {expect,test} from 'bun:test'
import {promptPreview} from '../../../src/features/remote/phone-prompt-preview.js'

function setup(load?: (session:string,before:number|null)=>Promise<{before:number;prompts:string[]}>) {
  const button = () => ({hidden:true,disabled:false,onclick(){}})
  const previous=button(), next=button(), close=button(), panel={hidden:true}, label={textContent:''}, body={textContent:'',scrollTop:0}
  const preview=promptPreview({previous,next,close,panel,label,body,load})
  const view={sessionId:'one',messages:[{role:'user',text:'first'},{role:'assistant',text:'reply'},{role:'user',text:'latest\nquestion'}]}
  preview.update(view)
  return {preview,view,previous,next,close,panel,label,body}
}

test('preview pages from the newest prompt in place and an incoming turn does not shift the open history',()=>{
  const {preview,view,previous,next,panel,body,label}=setup()
  expect(previous.hidden).toBe(false); expect(next.hidden).toBe(true)
  previous.onclick(); expect(body.textContent).toBe('latest\nquestion'); expect(label.textContent).toContain('2 / 2')
  preview.update({...view,messages:[...view.messages,{role:'user',text:'new arrival'}]})
  previous.onclick(); expect(body.textContent).toBe('first'); expect(previous.disabled).toBe(true)
  next.onclick(); expect(body.textContent).toBe('latest\nquestion'); next.onclick(); expect(panel.hidden).toBe(true)
  previous.onclick(); expect(body.textContent).toBe('new arrival')
})

test('older prompts cross the live tail and successive archive pages, preserving repeated messages',async()=>{
  const cursors:(number|null)[]=[]
  const {previous,body}=setup(async (_,before)=>{
    cursors.push(before); return before===null ? {before:2,prompts:['old','first','latest\nquestion','new arrival']} : {before:0,prompts:['start','start']}
  })
  for(const expected of ['latest\nquestion','first','old','start','start']) { await previous.onclick(); expect(body.textContent).toBe(expected) }
  expect(cursors).toEqual([null,2]); expect(previous.disabled).toBe(true)
})

test('a tool-only tail still opens history; a stale archive response cannot reach another session',async()=>{
  const delayed=Promise.withResolvers<{before:number;prompts:string[]}>()
  const {preview,previous,panel,body}=setup(()=>delayed.promise)
  preview.update({sessionId:'old',messages:[{role:'notice',text:'tool output'}],messageOffset:40})
  expect(previous.hidden).toBe(false); const pending=previous.onclick(); expect(previous.disabled).toBe(true)
  preview.update({sessionId:'new',messages:[]}); delayed.resolve({before:0,prompts:['private old text']}); await pending
  expect(panel.hidden).toBe(true); expect(body.textContent).toBe('')
})

test('close, editing, folding or switching sessions clears the read-only preview',()=>{
  const {preview,view,previous,close,panel,body}=setup()
  previous.onclick(); close.onclick(); expect(panel.hidden).toBe(true); expect(body.textContent).toBe('')
  previous.onclick(); preview.setCompact(true); expect(previous.hidden && panel.hidden).toBe(true)
  preview.setCompact(false); previous.onclick(); preview.update(null); expect(previous.hidden && panel.hidden).toBe(true)
  preview.update(view); previous.onclick(); preview.update({sessionId:'two',messages:[]}); expect(previous.hidden && panel.hidden).toBe(true)
  expect(body.textContent).toBe('')
})
