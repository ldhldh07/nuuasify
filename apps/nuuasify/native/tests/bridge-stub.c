#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <pthread.h>
#include <stdatomic.h>
static atomic_int live=0, active=0, buffers=0, maximum=0;
static char *reply(const char *value){ atomic_fetch_add(&buffers,1); return strdup(value); }
char *nuuasify_core_open(const char *config){atomic_store(&live,1); return reply("{\"ok\":true,\"result\":{\"handle\":1}}");}
char *nuuasify_core_request(uint64_t h,const char *method,const char *args){
 if(pthread_main_np())return reply("{\"ok\":false,\"error\":\"main-thread\"}");
 int count=atomic_fetch_add(&active,1)+1;
 int previous=atomic_load(&maximum);
 while(previous<count && !atomic_compare_exchange_weak(&maximum,&previous,count)){}
 usleep(strcmp(method,"slow")==0?200000:10000); atomic_fetch_sub(&active,1);
 if(!atomic_load(&live))return reply("{\"ok\":false,\"error\":\"closed\"}");
 return reply("{\"ok\":true,\"result\":true}");
}
char *nuuasify_core_poll(uint64_t h){return reply("{\"ok\":true,\"result\":[{\"event\":\"changed\",\"value\":{}}]}");}
void nuuasify_core_close(uint64_t h){atomic_store(&live,0);usleep(250000);}
void nuuasify_core_string_free(char *p){if(p){atomic_fetch_sub(&buffers,1);free(p);}}
int nuuasify_core_cli(int argc,const char *const *argv){return 0;}
int stub_buffers(void){return atomic_load(&buffers);}
int stub_maximum(void){return atomic_load(&maximum);}
