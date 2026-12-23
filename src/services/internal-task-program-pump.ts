/** Small program-only deadline pump; durable stores own work and recovery.
 * Coalesces events, retains notifications arriving during awaits, and backs off
 * overdue work rather than polling a failed operation at a fixed frequency. */
export class InternalTaskProgramPump {
 private timer?:ReturnType<typeof setTimeout>;private due=Infinity;private running=false;private stopped=true;private notified=false;private failures=0;
 constructor(private readonly options:{run:()=>Promise<void>;nextDueAt:()=>number|undefined;recoveryMs?:number;now?:()=>number;onError?:(error:unknown)=>void}){}
 private now(){return (this.options.now??Date.now)();}
 start(){if(!this.stopped)return;this.stopped=false;this.notify();}
 stop(){this.stopped=true;if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.due=Infinity;}
 notify(){if(this.stopped)return;this.notified=true;this.failures=0;this.schedule(0);}
 private schedule(delay:number){if(this.stopped||this.running)return;const due=this.now()+delay;if(this.timer&&this.due<=due)return;if(this.timer)clearTimeout(this.timer);this.due=due;this.timer=setTimeout(()=>{this.timer=undefined;this.due=Infinity;void this.tick();},delay);this.timer.unref?.();}
 private async tick(){if(this.stopped||this.running)return;this.running=true;this.notified=false;let failed=false;
  try{await this.options.run();}catch(error){failed=true;this.options.onError?.(error);}
  finally{this.running=false;if(this.stopped)return;if(this.notified){this.schedule(0);return;}
   let deadline:number|undefined;try{deadline=this.options.nextDueAt();}catch(error){failed=true;this.options.onError?.(error);}
   const overdue=deadline!==undefined&&deadline<=this.now();this.failures=failed||overdue?this.failures+1:0;
   const retry=Math.min(60_000,1000*2**Math.min(this.failures-1,6));
   const delay=failed||overdue?retry:Math.min(this.options.recoveryMs??60_000,deadline===undefined?Infinity:Math.max(1,deadline-this.now()));
   this.schedule(delay);
  }
 }
}
