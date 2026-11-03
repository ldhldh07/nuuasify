#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <pthread.h>
#include <stdatomic.h>
static atomic_int live=0, active=0, buffers=0, maximum=0;
static atomic_int blocked=0, block_released=0, close_released=0, hold_close=0;
static pthread_mutex_t gate_lock=PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t gate_changed=PTHREAD_COND_INITIALIZER;
static void wait_for_release(atomic_int *flag){
 pthread_mutex_lock(&gate_lock);
 while(!atomic_load(flag))pthread_cond_wait(&gate_changed,&gate_lock);
 pthread_mutex_unlock(&gate_lock);
}
static void release_gate(atomic_int *flag){
 pthread_mutex_lock(&gate_lock);
 atomic_store(flag,1);pthread_cond_broadcast(&gate_changed);
 pthread_mutex_unlock(&gate_lock);
}
static char *reply(const char *value){ atomic_fetch_add(&buffers,1); return strdup(value); }
char *nuuasify_core_open(const char *config){atomic_store(&live,1); return reply("{\"ok\":true,\"result\":{\"handle\":1}}");}
char *nuuasify_core_request(uint64_t h,const char *method,const char *args){
 if(pthread_main_np())return reply("{\"ok\":false,\"error\":\"main-thread\"}");
 int count=atomic_fetch_add(&active,1)+1;
 int previous=atomic_load(&maximum);
 while(previous<count && !atomic_compare_exchange_weak(&maximum,&previous,count)){}
 if(strcmp(method,"blocked")==0){atomic_store(&blocked,1);wait_for_release(&block_released);atomic_store(&blocked,0);}
 else usleep(strcmp(method,"slow")==0?200000:10000);
 atomic_fetch_sub(&active,1);
 if(!atomic_load(&live))return reply("{\"ok\":false,\"error\":\"closed\"}");
 return reply("{\"ok\":true,\"result\":true}");
}
char *nuuasify_core_poll(uint64_t h){return reply("{\"ok\":true,\"result\":[{\"event\":\"changed\",\"value\":{}}]}");}
void nuuasify_core_close(uint64_t h){atomic_store(&live,0);if(atomic_load(&hold_close))wait_for_release(&close_released);else usleep(250000);}
void nuuasify_core_string_free(char *p){if(p){atomic_fetch_sub(&buffers,1);free(p);}}
int nuuasify_core_cli(int argc,const char *const *argv){return 0;}
int stub_buffers(void){return atomic_load(&buffers);}
int stub_maximum(void){return atomic_load(&maximum);}
int stub_blocked(void){return atomic_load(&blocked);}
int stub_block_released(void){return atomic_load(&block_released);}
int stub_close_released(void){return atomic_load(&close_released);}
void stub_release_blocked(void){release_gate(&block_released);}
void stub_hold_close(void){atomic_store(&hold_close,1);}
void stub_release_close(void){release_gate(&close_released);}
