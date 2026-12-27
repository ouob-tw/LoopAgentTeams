# vm 資料檔格式

給 host-guard 規則與維護者看。資料根目錄是 `$VM_HOME`，沒設時是 `~/vm`；`vm.py --root` 優先。vm 寫的檔案一律先寫暫存檔再改名取代。時間字串一律 UTC，格式 `2026-11-17T03:00:00Z`。

## 機器清單

| 檔案 | 內容 | 誰寫 |
|---|---|---|
| `machines.yaml` | 機器清單 | 使用者手改；`vm add` 與一次性轉換由 vm.py 寫（保留註解與順序） |
| `machines.index.json` | 給 host-guard 讀的清單副本（host-guard 沒有 YAML 套件），有 `avds` 時另有同名的鍵（內容照抄）；`machines.yaml` 讀不懂時 vm 也沿用它 | vm.py 每次讀到 `machines.yaml` 時依內容重新產生 |
| `<機器>/create.sh` | 重建容器用的 `docker create` 指令 | vm.py 依 `create` 設定產生，不要手改；檔頭沒有「產生的檔案」的（手寫的）不覆蓋 |
| `host.yaml` | 宿主機清單 | 使用者手改；`vm host add` 由 vm.py 寫（保留註解與順序） |
| `hosts.index.json` | 給 host-guard 讀的主機清單副本，另附每個 SSH 名稱實際連到的位址；`host.yaml` 讀不懂時 vm 也沿用它 | vm.py 每次讀到 `host.yaml` 時依內容重新產生 |

host-guard 把上面兩個清單檔與下面的狀態檔一起擋下 Agent 的寫入；`machines.index.json` 還不存在時（vm 尚未轉換）改讀舊的 `machines.json`。

### machines.yaml

```yaml
machines:
  win:
    container: busi-vm-win
    memory_gb: 14.0
    ports: {web: 15530, rdp: 15531, ssh: 15532}
    ssh_host: busi-win
    folder: win
    kind: windows
    disk_gb: 100
    create:
      image: "dockurr/windows"
      env_files: [ssh/windows.env]
      env:
        VERSION: 11e
        CPU_CORES: '4'
      devices: [/dev/kvm, /dev/net/tun]
      cap_add: [NET_ADMIN]
      volumes:
        win/storage: /storage
        win/oem: /oem
      publish: {web: 8006, rdp: [3389/tcp, 3389/udp], ssh: 22}
      cpus: 4
      cpuset: "0-3"
      restart: "no"
      stop_timeout: 120
      log_opts: {max-size: 10m, max-file: '3'}
rules:
  windows:
    min: {memory_gb: 10, disk_gb: 60}
    max: {cores: 8, memory_gb: 32, disk_gb: 150}
  macos:
    min: {memory_gb: 8, disk_gb: 50}
    max: {cores: 8, memory_gb: 32, disk_gb: 150}
  android:
    min: {memory_gb: 4, disk_gb: 15}
    max: {cores: 4, memory_gb: 12, disk_gb: 50}
avds:
  lab-a35:
    host: lab
    memory_gb: 4.0
    cores: 4
    disk_gb: 15.0
    image: system-images;android-35;google_apis_playstore;x86_64
    device: pixel_6
```

- 鍵是機器名（小寫英數字與連字號）。YAML 依 1.2 規則讀（`no` 是文字，不是布林）。
- `container`：Docker 容器名稱，清單內唯一。host-guard 用它判斷 `docker` 指令是否針對清單內機器。
- `memory_gb`：開機所需記憶體（G），也是 `create.sh` 的 `--memory` 與 `--memory-swap`。
- `ports`：連線埠名稱 → 本機埠號。
- `folder`：資料夾，相對於資料根目錄，等於機器名。
- `kind`（可省略）：機器種類，`rules` 的鍵；`vm add` 寫入。
- `disk_gb`（可省略）：硬碟上限（G）；`vm add` 寫入。
- `host`（可省略）：機器所在的主機，`host.yaml` 裡的名稱；沒寫就是這台中控主機（`local`）。寫了 `host.yaml` 沒有的主機時整份清單當成讀不懂（見下）。機器在別台主機時，`create.sh` 的 `ROOT` 是那台的 `vm_root`，`volumes` 照樣相對於它；`env_files`（密碼等）仍放在中控主機的資料根目錄，vm 從這裡讀（例如 `DISK_SIZE`）；`create.sh` 裡的 `--env-file "$ROOT/…"` 指的是那台主機上的路徑，所以這種 `create.sh` 不能直接拿到那台執行：`vm add --host`／`vm create` 由 vm 在那台建立容器，`--env-file` 改指向傳到那台 `<vm_root>/.tmp/env-<機器>-<亂數>-<序號>` 的暫存複本（權限 0600、資料夾 0700），`docker create` 結束後不論成敗立刻 shred；斷線留下的會在 vm 下次接觸那台時（拿著鎖時）先清掉。
- `create`（可省略；省略時不產生 `create.sh`）：
  - `image`、`command`：映像與其後的指令。
  - `env_files`：環境變數檔，相對於資料根目錄。**密碼等機密只能放在這種檔案裡**；`env` 的名稱含 PASS、PW、SECRET、TOKEN、PRIVATE、CREDENTIAL、API_KEY 時拒絕（vm 只能從名稱判斷，值本身是不是機密認不出來）。
  - `env`：名稱 → 值（文字或整數）。
  - `devices`、`cap_add`：`--device`、`--cap-add`。
  - `volumes`：主機路徑（相對於資料根目錄，必須在這台的 `folder` 底下）→ 容器路徑。
  - `publish`：`ports` 的名稱 → 容器埠（可加 `/udp`，多個寫成清單）；一律綁 `127.0.0.1`。
  - `cpus`、`cpuset`、`restart`、`stop_timeout`、`log_opts`：`--cpus`、`--cpuset-cpus`、`--restart`、`--stop-timeout`、`--log-opt`。

`avds`（可省略）：`vm add android --host` 在別台主機建立的模擬器，鍵是 AVD 名稱（英數字、點、底線、連字號）。`host` 是 `host.yaml` 裡的主機（不能是 `local`：這台的模擬器不登記）；`memory_gb` 是 `hw.ramSize`（開機記憶體需求再加 2G）；`cores` 是 `hw.cpu.ncore`（開機綁幾個核心）；`disk_gb` 是資料分割大小，計入那台主機的硬碟用量；`image`、`device` 是建立時用的系統映像與裝置（可省略）。AVD 放在那台 `vm_root` 的 `avd/`。別台主機上不在這裡的 AVD 一律不能借；同一個名稱出現在兩台主機上（含這台的 AVD 資料夾）時誰都不能借。

`rules`：機器種類 → `min`、`max`，各是 `cores`（核心數）、`memory_gb`、`disk_gb`（G）→ 大於 0 的數字，任一項可省略（省略就不檢查），同一項 `min` 不能大於 `max`。最上層只能有 `machines`、`rules` 與 `avds`。沒有 `rules` 鍵時 vm 把上面的預設值以文字附加在檔案末尾一次（記 `rules`）；某種類不在 `rules` 裡就不能用 `vm add` 登記那種機器（例如 Linux：先加上 `linux` 的 min／max，再用 `--kind linux`）。只有 `vm add` 用到；`machines.index.json` 不含 `rules`。

`create.sh` 依上面的順序寫出參數，路徑以檔頭的 `ROOT=<資料根目錄>` 起算。`vm add --create-file` 與轉換時讀的 `docker create` 指令只收上列參數；其他參數拒絕，避免產生的 `create.sh` 和原指令效果不同。

### 從 machines.json 轉換

`machines.yaml` 不存在而 `machines.json` 存在時，vm 每次執行先嘗試轉換：寫出 `machines.yaml`，讀回核對每台欄位值相同後，用 `trash-put` 把 `machines.json` 移到垃圾桶（移不走就刪掉剛寫的 `machines.yaml`）。每台的 `create.sh` 能完整轉成 `create` 設定、且產生的版本讀回一致的，舊檔移到垃圾桶並換成產生的版本；不能轉的原檔不動、那台沒有 `create`，訊息寫明原因。轉換失敗時 vm 繼續讀 `machines.json`，`vm add` 拒絕。

## 主機清單

### host.yaml

```yaml
hosts:
  lab:
    ssh: lab
    vm_root: /home/u/vm
    limits: {memory_gb: 23, cores: 16, disk_gb: 200}
    kinds: [android, windows]
    android_sdk: /home/u/Android/Sdk
    java_home: /home/u/jdk-17
  local:
    limits: {memory_gb: 100, cores: 28}
```

- 鍵是主機名（小寫英數字與連字號）。`local` 是這台中控主機：不能寫 `ssh`，`limits` 可只寫部分；沒有 `local` 這筆時，上限取實際值（記憶體總量−8G、核心總數−2；硬碟不設上限，只看實際剩餘）。
- `ssh`：`~/.ssh/config` 的名稱，vm 以 `ssh -T -o BatchMode=yes -o ControlMaster=auto -o ControlPath=<資料根目錄>/.ssh-ctl/%C -o ControlPersist=120 -- <ssh> '<指令>'` 執行，每個參數都加引號。SSH 自己的結束碼 255 視為主機連不上。
- `vm_root`：那台主機上的資料夾；`vm host add` 寫入解析後的完整路徑（預設 `~/vm`）。
- `limits`：分給虛擬機的上限，`memory_gb`、`cores`、`disk_gb`，都大於 0；`local` 以外三項都要寫。
- `kinds`（可省略）：允許的機器種類（`rules` 的鍵）；省略時不限。
- `android_sdk`、`java_home`（可省略）：那台主機上的 Android SDK 與 JDK 資料夾；`vm host add` 寫入在那台解析後的完整路徑（`~` 指那台的家目錄）。`vm add android --host` 兩個都要有。
- 讀不懂時沿用上次的 `hosts.index.json` 並印警告；`vm host add` 與 `vm add --host` 拒絕。

### hosts.index.json

```json
{"generated_by": "vm 由 host.yaml 產生，不要手改",
 "hosts": {"lab": {"ssh": "lab", "vm_root": "/home/u/vm",
                   "limits": {"memory_gb": 23, "cores": 16, "disk_gb": 200},
                   "kinds": ["android", "windows"],
                   "ssh_target": {"hostname": "lab.example", "port": 1004, "user": "u"}}}}
```

`host.yaml` 的每台主機原樣照抄，另加 `ssh_target`：`ssh -G <ssh>` 讀到的 `hostname`、`port`、`user`（不連線；讀不到就沒有這欄，SSH 名稱沒變時沿用上次的）。host-guard 用它認出指向 vm 主機的 ssh 指令；每台機器在哪台主機、用哪些埠看 `machines.index.json` 的 `host` 與 `ports`。

## Docker 清理保留清單

`~/.config/docker-clean/containers.yaml`（測試用 `VM_KEEP_LIST` 指定）的 `keep.container_names`。`vm add` 只插入一行新的容器名稱（已在清單就不動），其他內容與註解不變；插入後讀回核對，對不上就不寫並警告。`vm list`、`vm status` 對不在清單的登記機器印警告。別台主機上建立的容器加進那台自己的 `~/.config/docker-clean/containers.yaml`（同樣的插入與核對，權限不變）；那台沒有這個檔案就不加。

## 狀態檔（只能由 vm.py 寫入）

| 檔案 | 內容 |
|---|---|
| `leases.json` | 借用紀錄 |
| `watch-state.json` | 看守狀態 |
| `vm.log` | 動作紀錄，一行一筆 JSON，只會附加 |
| `.lock` | 鎖檔；所有狀態轉換都在 `flock` 排他鎖內完成 |
| `.claims.lock` | 把借用同步到 hcom 時的鎖檔，不擋其他 vm 動作 |
| `.ssh-ctl/` | 每台主機共用的 SSH 連線（權限 0700） |
| `tunnels/<機器>.log` | 最近一次 `vm tunnel` 時 ssh 的訊息 |

### leases.json

```json
{"leases": {
  "win": {"borrower": "luna", "human": false, "purpose": "測試安裝程式",
          "borrowed_at": "2026-11-17T00:00:00Z", "expires_at": "2026-11-17T03:00:00Z",
          "powered_on_at": "2026-11-17T00:00:00Z", "warned": false,
          "absent_since": null,
          "stop_failed": {"reason": "到期", "release": true, "error": "...",
                          "notified_at": "2026-11-17T03:00:00Z"}}
}}
```

- 沒有鍵的機器就是沒人借用。
- Android 模擬器的鍵是 `android:<AVD 名稱>`，另有下列欄位（範例見下）。
- `borrower`：HCOM 實例名稱，使用者借用時是 `使用者`（`human` 為 true）。host-guard 判斷「呼叫者是不是這台的借用者」就比對這個欄位與呼叫者的 `HCOM_INSTANCE_NAME`。
- `powered_on_at`：最近一次由 vm 開機的時間；開機後 10 分鐘內算「開機中」，記憶體檢查會扣除它的需求。
- `expires_at`：到期時間。過了到期時間但機器還沒關掉的借用（例如關機失敗）仍算使用中，同步到 hcom 的占用會持續延長，預計結束時間（`ends_at`）維持原本的到期時間。
- `session_id`：借用者借用時的 session（同步到 hcom 用，認得出同名的不同助理）；不知道、使用者借用或舊借用時是 null 或沒有這欄。
- `warned`：到期提醒已發；延長時歸零。
- `absent_since`：看守第一次發現借用者不在 HCOM 上的時間。
- `stop_failed`：只在關機失敗時出現；`release` 為 true 表示關機成功後要清除借用。
- `host_down_notified`：只在機器所在主機連不上、到期關機延後時出現，記下以 HCOM 通知的時間（每次斷線只通知一次）；主機連回後移除。
- `tunnels`：只在借用者用 `vm tunnel` 開了轉接時出現，一條轉接一筆：`{"pid": 4321, "started": "2026-11-17T00:05:00Z", "ports": {"web": [8006, 8006], "rdp": [17000, 3389]}, "opened_at": "..."}`。`pid` 與 `started`（`ps` 的啟動時間，UTC 到秒）認定那個 `ssh -f -N` 程序；`ports` 是 標籤 → [本機埠, 那台的埠]，兩端都綁 `127.0.0.1`。歸還、到期、強制收回時 vm 先確認 PID 與啟動時間再送 SIGTERM（不行再 SIGKILL），然後移除這欄。
- 機器在哪台主機看 `machines.yaml` 的 `host`；Android 模擬器的借用在別台主機時另記 `host`（主機名）。每筆模擬器借用都記 `cores`（最近一次開機以 `taskset -c` 綁定的核心，例如 `"8-11"`），用量與核心重疊照這兩欄算。

```json
{"leases": {
  "android:pixel": {"borrower": "luna", "human": false, "purpose": "測試登入",
                    "borrowed_at": "...", "expires_at": "...", "powered_on_at": "...",
                    "warned": false, "kind": "android", "avd": "pixel",
                    "avd_home": "/home/u/.android/avd", "sdk": "/home/u/Android/Sdk",
                    "memory_gb": 4.0, "port": 5600, "serial": "emulator-5600",
                    "emulator_args": ["-cores", "2"],
                    "lease_id": "3f9c2a1b7d4e8f60", "adb_port": 5700,
                    "adb_pid": 4001, "adb_started_at": "2026-11-17T00:00:00Z",
                    "cores": "0-1"}
}}
```

- `avd_home`：模擬器所在資料夾（啟動時給 `ANDROID_AVD_HOME`）；`sdk`：用來啟動的 SDK 根目錄。有 `host` 時兩者都是那台主機上的路徑。
- `memory_gb`：`hw.ramSize` 加 2G，讀不到時 4。
- `port`：模擬器主控台埠（偶數，5600–5698，在預設 adb 服務的掃描範圍 5555–5585 以外），模擬器名稱是 `serial`（`emulator-<port>`）。
- `emulator_args`：`--emulator-args` 給的額外參數，`vm start` 重開時沿用。
- `lease_id`：借用編號（16 個十六進位字元），借用期間不變（轉給使用者也不變）。這筆借用的 adb 服務與模擬器環境都帶 `VM_ADB_LEASE=<lease_id>`。
- `adb_port`：這筆借用專用 adb 服務的埠（5700–5799，不會是 5037）。host-guard 要判斷 `-P`／`ANDROID_ADB_SERVER_PORT` 是否指到借用服務時，比對這個欄位。
- `adb_pid`、`adb_started_at`：最近一次核對到的服務 PID 與啟動時間（UTC，到秒）；還沒核對到時是 null。
- `starting`：只在 vm 開機進行中出現；vm 拿著鎖時看到它，表示上一次開機中途被中斷，會先收拾再處理。
- `adb_notified_at`：服務埠被別的程式占用時，最近一次以 HCOM 通知的時間（10 分鐘內不重複通知）。
- 改版前的舊借用沒有 `lease_id` 與 `adb_*` 欄位，`port` 可能在 5554–5682 或是 null。

服務歸屬：一個程序屬於這筆借用的 adb 服務，條件是它聽在 `adb_port`（`ss -ltnpH`）、屬於同一個使用者（`/proc/<pid>/status` 的 Uid）、且 `/proc/<pid>/environ` 的 `VM_ADB_LEASE` 等於 `lease_id`。沒有這個標記的程序一律當成別人的。借用在別台主機時，這些都在那台查（ps、ss、`/proc`、主控台、kill 經 SSH 在那台執行），adb 用那台 SDK 的 `platform-tools/adb`。

### watch-state.json

```json
{"low_memory": true, "since": "2026-11-17T03:00:00Z",
 "android_baseline": [3461763], "android_unleased": {"android:tablet": "2026-11-17T03:00:00Z"}}
```

- `low_memory` 為 true 時拒絕這台中控主機上的開機，直到看守量到可用記憶體回到 8G 以上。
- `host_low_memory`：別台主機的低記憶體旗標，主機名 → 開始時間；在裡面的主機拒絕開機，只影響那台。
- `hosts_down`：看守這輪連不上的別台主機，主機名 → 第一次連不上的時間；連回後移除。
- `stray_tunnels`：借用結束時沒關掉的轉接（格式同借用的 `tunnels`，另加 `machine`）。看守每輪再試；在清單裡的機器先不借出，免得前一筆的轉接連到下一筆。
- `android_baseline`：看守第一次處理模擬器時，已在執行且沒有借用的模擬器程式 PID。這些程式不會因沒借用被關；程式結束就從清單移除。鍵存在就表示已經記過，不會再記。
- `android_unleased`：之後才出現、沒有借用的模擬器與第一次看到的時間；滿 10 分鐘關機。

### 模擬器的程式

看守與 `vm` 用 `ps -ww -eo pid=,lstart=,args=`（`LC_ALL=C`、`TZ=UTC`）找模擬器：程式名是 `emulator` 或 `qemu-system-*`，且參數有 `-avd <名稱>` 或 `@<名稱>` 才算。PID 加啟動時間認定同一個程序。主控台埠取 `-port N` 或 `-ports N,M` 的第一個數字。

### vm.log

```json
{"time": "2026-11-17T02:50:00Z", "action": "remind", "machine": "win", "borrower": "luna", "reason": "10 分鐘後到期", "by": "watch"}
```

`by` 是 `watch`（看守）、借用者名稱或 `使用者`。轉換機器清單記 `migrate`，補上預設 `rules` 段落記 `rules`，`vm add` 改保留清單記 `keep-list`。看守的 `action`：`remind`、`stop`、`release`、`absent`、`stop-failed`、`retry-stop`、`low-memory`、`low-memory-end`，模擬器另有 `baseline`（記下已在執行的模擬器）與 `unleased`（第一次看到沒借用的模擬器）。模擬器的 adb 服務與開機另有：`boot-failed`（開機失敗或中途被中斷，已收拾、借用保留）、`adb-restart`（服務不見了，已以隔離環境重開）、`adb-extra-device`（裝置清單重讀後仍多出不明裝置）、`adb-unreadable`（讀不到裝置清單）、`adb-no-device`（等不到自己的模擬器出現在服務上）、`adb-port-taken`（服務埠被別的程式占用）、`orphan-server`（看守結束借用已不存在、卻帶著 vm 借用編號的 adb 服務）、`adb-halted`（vm adb 重試前核對到裝置清單多出不明裝置，已停下這筆借用的模擬器與服務）。舊版的 `adopt`（接手已在執行的模擬器）不再產生。轉接：`tunnel-open`、`tunnel-close`（`reason` 寫原因，沒關掉的也寫在裡面）、`tunnel-gone`（轉接程式已自行結束）。別台主機上建立容器：`create`、`create-failed`、`tmp-left`（密碼暫存檔這次沒刪掉）、`tmp-sweep`（連回後清掉的殘留暫存檔名稱）、`tmp-sweep-failed`（殘留暫存檔刪不掉；這時 vm 不對那台動作）。主機另有：`host-add`（`vm host add` 登記主機，`reason` 是寫入的內容）、`add`（`machine` 為 `android:<名稱>` 時是 `vm add android` 在別台主機建立的模擬器）、`host-down`（看守第一次連不上某台主機）、`host-up`（連回）、`host-down-deferred`（機器到期或待關機時主機連不上，關機延後並已通知）；別台主機的 `low-memory`、`low-memory-end` 的 `reason` 以「主機 <名稱>」開頭。模擬器的 `stop`（以及 `boot-failed` 的收拾；模擬器已關、只剩 adb 服務關不掉的 `stop-failed`）另有 `route` 欄位，記下是什麼結束了模擬器：`console-kill`（經主控台 `kill`）、`sigterm`、`sigkill`，或 `not-running`（要關時已經不在）。

## 其他資料（不是狀態檔）

- `<機器>/`：該機磁碟、掛載資料與客體安裝檔。
- `android/<AVD 名稱>.log`：vm 最近一次啟動該模擬器的輸出。
- 別台主機的 `vm_root` 底下：`avd/`（`vm add android` 建立的模擬器）、`android/<AVD 名稱>.log`（開機輸出）、`android/tmp/<lease_id>/`（`vm adb` 傳送中的檔案；每個指令結束就刪，那筆借用結束時整個刪掉）。
- `ssh/`：`config` 與金鑰（連進虛擬機用，不是連宿主機的）。
- `browser/`：操作虛擬機網頁畫面用的瀏覽器資料。
