import {expect,test} from 'bun:test'
import {MessengerStore} from '../src/cli/messaging/store'
test('late signed events retain deterministic history order, snapshot pages and sparse unread identity',()=>{
 const s=new MessengerStore(':memory:')
 try{
  s.upsertAccount({id:'a',name:'A',createdAt:1});s.upsertRoom({id:'r',name:'R',incomplete:false})
  const put=(ref:string,epoch:number,lamport:number)=>s.putMessage({ref,roomId:'r',timestamp:100-lamport,authorAccountId:'other',text:ref,membershipEpoch:epoch,lamportTs:lamport},{accountIds:['a']})
  put('late-sort-3',1,3);put('late-sort-1',1,1)
  const page=s.read('a','r',{limit:1});expect(page.items[0].ref).toBe('late-sort-1')
  s.ack('a',{roomId:'r',coverageToken:page.coverageToken});put('late-sort-2',1,2)
  expect(s.read('a','r',{cursor:page.cursor}).items.map(m=>m.ref)).toEqual(['late-sort-3'])
  expect(s.read('a','r').items.map(m=>m.ref)).toEqual(['late-sort-1','late-sort-2','late-sort-3'])
  expect(s.inbox('a').items[0].unread).toBe(2)
  expect(s.inbox('a').items[0].lastMessage?.ref).toBe('late-sort-3')
  put('epoch-2',2,1);expect(s.read('a','r').items.at(-1)?.ref).toBe('epoch-2')
 }finally{s.close()}
})
