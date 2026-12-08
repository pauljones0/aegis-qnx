QCC ?= qcc
OUT ?= ../.run/bin
VARIANT ?= gcc_ntox86_64
CFLAGS = -V$(VARIANT) -std=c11 -D_QNX_SOURCE -O2 -Wall -Wextra -Werror \
         -Wshadow -Wformat=2 -Wundef -fno-common -fstack-protector-strong \
         -D_FORTIFY_SOURCE=2 -fPIE -pie -Wl,-z,relro,-z,now

BINS = $(OUT)/aegis-lidar $(OUT)/aegis-motor $(OUT)/aegis-brake $(OUT)/aegis-planner \
       $(OUT)/aegis-infotainment $(OUT)/aegis-mono $(OUT)/aegis-guardian

.PHONY: all clean
all: $(BINS)

$(OUT)/aegis-lidar: aegis_lidar.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_lidar.c -lslog2 -lsecpol -lm

$(OUT)/aegis-motor: aegis_motor.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_motor.c -lslog2 -lsecpol -lm

$(OUT)/aegis-brake: aegis_brake.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_brake.c -lslog2 -lsecpol

$(OUT)/aegis-planner: aegis_planner.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_planner.c -lslog2 -lm

$(OUT)/aegis-infotainment: aegis_infotainment.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_infotainment.c -lslog2 -lm

$(OUT)/aegis-mono: aegis_mono.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_mono.c -lm

$(OUT)/aegis-guardian: aegis_guardian.c aegis_proto.h | $(OUT)
	$(QCC) $(CFLAGS) -o "$@" aegis_guardian.c -lslog2 -lsocket -lsecpol

$(OUT):
	mkdir -p "$@"

clean:
	rm -rf "$(OUT)"
