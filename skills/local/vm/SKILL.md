---
name: vm
description: Use before using, starting, stopping or creating a full-OS virtual machine on this host (the Windows or macOS Docker containers, or a new one), before creating, starting or running adb against an Android emulator (AVD) on this host or another vm host such as lab, when a vm command or host-guard refused you, or when you receive a vm reminder, reclaim or adb-check notice. Covers borrowing, extending, returning, adding a new machine (also on another host such as lab), opening an SSH tunnel to a machine on another host (vm tunnel), borrowing Android emulators and operating them through vm adb, connecting over ssh, web screen or remote desktop, and the watcher service.
---

# 主機虛擬機借用（vm）

主機上的完整作業系統虛擬機（Docker 包的 Windows、macOS，以及日後登記的機器）與 Android 模擬器一律借用後才用：誰在用、用到幾點都記在一處，別人不能開關或延長你借走的機器。以下 `<skill>` 指本技能安裝後的目錄，`vm` 指：

```bash
uv run --script <skill>/scripts/vm.py
```

讀機器清單要用的 YAML 套件寫在 vm.py 開頭，uv 第一次執行時自動安裝，不用手動裝；用其他方式啟動（例如 `uv run --no-project python …/vm.py`）缺套件時，vm 會自動改用 `uv run --script` 重新執行。

借用者取自 HCOM 實例名稱（`HCOM_INSTANCE_NAME`），所以 Agent 要在 HCOM 下執行；沒有這個名稱時一律拒絕，也沒有參數能指定借用者。時間一律顯示台北時間。

## 什麼時候借用

開機、ssh 進去、用網頁畫面或遠端桌面之前先借；用完立刻歸還。機器沒在執行也要借，借用就是開機的唯一方式。只是看狀態不用借。

## 各動作

| 指令 | 作用 |
|---|---|
| `vm list`、`vm status [機器]` | 每台的狀態（關機、開機中、執行中、關機失敗）、借用者、用途、到期時間與剩餘時間；指定機器時另列連線方式 |
| `vm borrow <機器> "<用途>" [--hours N]` | 借用並開機；預設 3 小時，最多 8 小時 |
| `vm extend <機器> [--hours N]` | 從目前到期時間往後延 N 小時（預設 3）；新到期最多現在起 8 小時 |
| `vm return <機器>` | 正常關機（給 2 分鐘）並清除借用 |
| `vm start <機器>` | 替自己借到但沒在執行的機器開機（登記後第一次開機、安裝中重開機、低記憶體關機後再開） |
| `vm adb android --avd <名稱> -- <adb 參數>` | 對自己借的 Android 模擬器下 adb 指令（見「Android 模擬器」） |
| `vm add <機器> ...` | 登記新機器，登記者成為借用者，不開機，產生 `create.sh` 並加入清理保留清單（見「新增機器」） |
| `vm add android --host <主機> --avd <名稱> ...` | 在別台主機建立並登記模擬器（見「別台主機上的模擬器」） |
| `vm host add`、`vm host list`、`vm host check` | 登記宿主機、看每台主機的上限與用量、重跑主機檢查（見「多台主機」） |
| `vm tunnel <機器> [--close]` | 替自己借的別台主機上的機器開（或關）SSH 轉接，兩端都只綁 `127.0.0.1`（見「多台主機」） |
| `vm create <機器>` | 在別台主機上建立自己借的機器的容器（不開機）；`vm add --host` 會自動做，失敗後重試用 |

看守程式（`vm watch`，以 systemd 使用者服務常駐）每 30 秒處理一次：

- 到期前 10 分鐘以 HCOM 提醒你一次；還要用就 `vm extend`。
- 到期時正常關機（2 分鐘）並清除借用。
- 你在 HCOM 上連續消失超過 30 分鐘，機器提早關機收回。
- 某台主機可用記憶體低於 8G 時，那台主機上的清單機器與模擬器關機，借用保留並通知你；記憶體恢復後 `vm start` 再開。其他主機上的機器不受影響。
- 機器所在的主機連不上時，借用照舊保留，見「多台主機」。
- 沒有借用卻在執行的清單機器會被關機，所以不要繞過 `vm` 直接開機；模擬器的規則見「Android 模擬器」。
- 關機失敗時借用保留、狀態標「關機失敗」，看守每輪重試並通知你。

借用、延長、歸還與收回時，vm 同時把目前全部借用送到 hcom（`hcom scope sync --source vm`），別人用 `hcom who <機器或主機>` 就查得到誰在用、用到幾點。hcom 失敗或 2 秒內沒回應時只印一行警告，動作照常完成；看守每 30 秒重送一次完整狀態，漏掉的會自動補上。舊版 hcom 沒有這個指令時略過。

## 被拒時怎麼辦

被拒時結束碼非零，訊息寫明原因與下一步，照著做：

- **別人借用中**：訊息列出借用者、用途與到期時間。等它歸還或到期，或改借其他機器；需要時用 HCOM 問借用者。不要排隊空等，也不要自己開關容器。
- **記憶體不夠**：開機要「可用記憶體扣掉還在開機中的機器需求」≥「這台需求＋8G（留給主機）」，訊息寫明還缺多少。等別的機器歸還後再試。
- **核心重疊**：這台固定的核心（cpuset）和同一台主機上另一台正在執行的虛擬機重疊時不開機，訊息列出那台與重疊的核心。等那台歸還或關機；要長期同時用請使用者改其中一台的核心。
- **超過主機上限**：同一台主機上正在執行的機器加上這台，記憶體或核心數會超過那台主機分給虛擬機的上限（`host.yaml`）時不開機，訊息列出算式。等同一台主機上別的機器歸還。
- **沒有空閒核心**：模擬器開機要綁同一台主機上沒被占用的核心，不夠時即使核心數沒超過上限也不開機、不留借用。等同一台主機上別的機器歸還。
- **主機連不上**：機器所在的主機經 SSH 連不上，這次什麼都沒做，借用紀錄不變。等主機連回再試；`vm host check <主機>` 可確認連線。
- **vm add 資源不合規則或硬碟不夠**：見「新增機器」的資源規則。
- **找不到模擬器**：訊息列出可借的名稱與搜尋過的資料夾；名稱打錯就改，還沒建立就先 `avdmanager create avd`。
- **同名模擬器在兩台主機**：改名前誰都不能借（`vm list android` 會標示）；請使用者決定改哪一台。
- **未登記的模擬器**：別台主機上沒經 `vm add android --host` 建立的模擬器不能借，vm 不開機也不留借用。
- **看守暫停開機**：那台主機的可用記憶體低於 8G，等它恢復。
- **找不到 HCOM 名稱**：在 HCOM 下啟動的 Agent 裡執行。
- **等不到鎖**：另一個動作（常是 2 分鐘的關機）正在進行，稍後再試。

## 使用者專用

- `vm borrow --human ...` 等動作加 `--human`，借用者記為「使用者」；使用者借用不發提醒、不做 HCOM 消失收回。
- `vm reclaim <機器> --to-human|--stop`：強制收回，先以 HCOM 通知原借用者，再轉給使用者或關機。

這兩個只給使用者在自己的終端機用；Agent 使用由 host-guard 擋下。

## 新增機器

1. 照官方說明（Windows：https://github.com/dockur/windows ，macOS：https://github.com/sickcodes/Docker-OSX ）寫好建立容器的 **`docker create`** 指令，存成一個檔案（例如 `/tmp/new-create.sh`），先不要執行：
   - `--name` 用要登記的容器名稱；
   - 掛載只用 `~/vm/<機器>/` 底下的路徑（可寫 `$HOME/vm/<機器>/…`）；
   - 連線埠只綁本機並用要登記的埠，例如 `-p 127.0.0.1:8100:8006`；
   - `--memory` 與 `--memory-swap` 都等於要登記的記憶體，例如 `--memory 16g --memory-swap 16g`；
   - 核心用 `--cpuset-cpus` 固定，選**不和其他已登記機器重疊**的核心（先用 `docker inspect --format '{{.HostConfig.CpusetCpus}}' 容器名稱` 看各機器用了哪些核心，也避開其他固定用途的容器）；
   - 密碼不寫進去：用 `--env-file` 指向 `~/vm/ssh/` 既有的密碼檔。`$(cat …)` 這類寫法會被拒絕。
2. `vm add <機器> --container <容器名> --memory-gb <G> --disk-gb <G> --port web=<埠> --port ssh=<埠> [--port rdp=<埠>] --ssh-host <ssh 名稱> --purpose "<用途>" --create-file <檔案> [--kind windows|macos]`。`--disk-gb` 是這台的硬碟上限（dockur/windows 指令裡有 `DISK_SIZE` 時要一致）；機器種類預設從映像判斷（dockurr/windows → windows，Docker-OSX → macos），看不出來就用 `--kind`（只能用 `rules` 裡有的種類；新種類例如 Linux 要請使用者先在 `rules` 加上它的最低／最高資源）。Windows 的指令一定要寫 `-e DISK_SIZE=<G>G`（或放在 env 檔），沒寫時 dockur/windows 用 64G。macOS 的指令要用 `IMAGE_PATH=<容器內路徑>`（`-e` 或 env 檔） 指向掛載資料夾裡的磁碟映像，vm 讀它的實際大小（照 `IMAGE_FORMAT`：沒設時 qcow2，讀檔頭的容量；`raw` 讀檔案大小；其他格式讀不出來）檢查最高值與主機剩餘硬碟，`--disk-gb` 要等於它；映像找不到或讀不了時只有使用者本人用 `--human` 能登記。vm 檢查這段指令，把設定寫進 `~/vm/machines.yaml`，產生 `~/vm/<機器>/create.sh`，並把容器名稱加進 Docker 清理工具的保留清單（`~/.config/docker-clean/containers.yaml`）。你成為借用者。指令有 vm 不認得的參數或不合上面規則時，vm add 拒絕並說明原因。
   - **資源規則**：每種機器的最低與最高資源寫在 `machines.yaml` 的 `rules` 段落（核心數、記憶體、硬碟上限），預設 Windows 最低 10G 記憶體／60G 硬碟、macOS 最低 8G／50G、Android 最低 4G／15G；Windows、macOS 最高 8 核心／32G／150G，Android 最高 4 核心／12G／50G。低於最低一律拒絕；超過最高只有使用者本人用 `--human` 登記時可以。拒絕訊息寫明是哪一項。核心數取 `--cpuset-cpus` 的核心數（沒有就用 `--cpus`），兩個都沒有就拒絕。
   - **主機硬碟**：資料根目錄所在硬碟的剩餘空間要有「這台的硬碟上限＋50G」，不夠就拒絕並顯示剩餘量。
3. `bash ~/vm/<機器>/create.sh` 建立容器（只建立，不開機）。
4. `vm start <機器>` 開機（記憶體檢查同借用），開始安裝。
5. 安裝期間照一般借用規則：要更久就 `vm extend`，到期會關機，需要時再 `vm start`。完成後 `vm return` 或繼續用。

`vm status <機器>`、`vm borrow`、`vm start` 會比對登記的 `memory_gb` 與容器的記憶體上限，也檢查和其他清單機器有沒有共用核心；這些不一致只印「警告」（寫明兩邊數字與修正方式）。但和**正在執行**的虛擬機共用核心時，`vm borrow`、`vm start` 不開機（見「被拒時怎麼辦」）；`vm borrow` 被拒時不留借用。看到警告就照訊息修正。`vm list`、`vm status` 也會對不在清理保留清單的登記機器印警告：停機久了的容器會被清理工具刪掉。

已登記機器的容器不見了（例如被清理工具刪掉）：`vm borrow` 只登記借用、不開機並說明下一步；`bash ~/vm/<機器>/create.sh` 重建（只建立），再 `vm start`。

不要用 `docker run` 建立掛 `/dev/kvm` 的容器：它會直接開機、跳過記憶體檢查，host-guard 會擋下。

## 多台主機

機器可以放在這台中控主機以外的宿主機（例如 lab）。借用紀錄、鎖與看守都只在中控主機上；機器在別台主機時，vm 把 docker 等指令經 SSH 送到那台執行（每台主機共用一條 SSH 連線，參數逐一加引號），Agent 的用法不變。主機登記在 `~/vm/host.yaml`，格式見 [FORMATS.md](FORMATS.md)；`machines.yaml` 裡機器的 `host` 欄位寫它在哪台主機，沒寫就是這台（`local`）。

```bash
vm host add lab --memory-gb 23 --cores 16 --disk-gb 200 --kinds android,windows
vm host list                 # 每台主機的上限與目前用量（連不上時標示）
vm host check lab            # 重跑登記時的檢查
vm add <機器> --host lab ...  # 登記放在 lab 的機器（其他參數同「新增機器」）
```

- **登記主機的前置條件**：中控主機 `ssh <名稱>` 不用密碼就能登入（`--ssh` 指定 `~/.ssh/config` 的名稱，預設等於主機名）；那台的帳號能免 sudo 用 Docker、實際讀寫得到 `/dev/kvm`（例如加進 kvm 群組後重新登入）、有 `/dev/net/tun`；硬碟剩餘至少「硬碟上限＋50G」。缺任何一項 `vm host add` 拒絕並列出缺什麼。要放 Android 模擬器的主機另給 `--android-sdk`、`--java-home`，缺工具時只提醒、不擋登記。
- **上限從哪來**：`--memory-gb`、`--cores`、`--disk-gb` 是那台主機分給虛擬機的上限，不能超過主機實際總量；沒給就用建議值（記憶體＝總量−8G、核心＝總數−2、硬碟＝剩餘−50G）並印出來。這台中控主機不用登記，上限預設為實際記憶體−8G、核心總數−2，硬碟只看實際剩餘；要另訂就 `vm host add local --memory-gb …`。改上限請使用者手改 `host.yaml`，再 `vm host check`。
- **用量只算同一台主機**：記憶體是那台正在執行的機器 `memory_gb` 總和（模擬器照「Android 模擬器」的算法）；核心是那台正在執行的機器固定的核心（cpuset）聯集，沒固定的以 `--cpus` 計數；硬碟是登記在那台的機器的硬碟上限總和。
- **三個時點的檢查**：
  - 登記主機：上限不超過實際總量，硬碟剩餘 ≥ 硬碟上限＋50G。
  - 新增機器（`vm add --host`）：種類的最低／最高照「新增機器」；那台已登記的硬碟上限總和加這台不超過它的硬碟上限；那台實際剩餘硬碟 ≥ 這台的硬碟上限＋50G；那台的 `kinds` 有寫時只收列出的種類。
  - 開機：那台正在執行的記憶體總和加這台不超過它的記憶體上限，且那台實際可用記憶體 ≥ 這台＋8G；固定的核心不和同一台主機上正在執行的機器重疊，核心數總和不超過它的核心上限。例如 lab 記憶體上限 23G、已在跑 12G 與 6G：再開 5G 剛好 23G 可以開（lab 實際可用要有 13G），再開 6G 是 24G 就拒絕。
- **主機連不上時**：`vm list` 把那台的機器標「主機連不上」；借用紀錄不清、不會借給別人，借用、歸還、開機都拒絕（延長照常）。看守照樣發到期提醒；到期時 vm 無法關機，借用保留並以 HCOM 通知借用者與主控一次，主機連回後看守先核對狀態，再收回已到期的機器。這台中控主機上的借用照常。
- **別台主機上的 Windows**：`vm add <機器> --host lab ...` 的 `--create-file` 照「新增機器」寫，路徑用那台的 `vm_root`（例如 `-v /home/kiwi/vm/<機器>/storage:/storage`），`--env-file` 指向 `<那台的 vm_root>/ssh/<檔名>`，檔案本身放在**這台**的 `~/vm/ssh/<檔名>`。登記後 vm 直接在那台建立容器（不開機）：先備妥映像（第一次下載可能要很久），再建好掛載資料夾、把密碼檔經 SSH 傳到那台的 `<vm_root>/.tmp/`、`docker create`，不論成功或失敗立刻刪掉（shred）暫存檔；那台若有 Docker 清理保留清單（`~/.config/docker-clean/containers.yaml`）也加進去。建立沒完成時登記與借用保留，照訊息處理後用 `vm create <機器>` 再建；不要自己到那台執行 `create.sh`。Windows 第一次開機會下載並安裝系統，要數十分鐘、用掉那台數十 G 硬碟。
- **連線（vm tunnel）**：別台主機上機器的連接埠只綁那台自己的 `127.0.0.1`，外部直接連沒有回應。借到後用 `vm tunnel <機器>` 開轉接：vm 在背景開一條 `ssh -N -L 127.0.0.1:<本機埠>:127.0.0.1:<那台的埠> <主機>`，登記的每個埠都轉，本機也只綁 `127.0.0.1`；本機埠預設和那台的埠同號，被占用或已登記給這台的機器時，改用 17000 起的空埠並印出對照。之後照「連線」用 `127.0.0.1:<本機埠>`（ssh 用 `-p <本機埠>` 指定埠）。`vm status <機器>` 列出轉接是否還在；連線斷過、轉接已中斷時再 `vm tunnel <機器>` 重開。`vm tunnel <機器> --close` 提早關；歸還後關機失敗、借用還在等關機時不能再開；歸還、到期、強制收回時 vm 自動關掉這筆借用開的所有轉接，下一位借用者要自己再開，前一筆的轉接關不掉時那台先不借出。Agent 不要自己手開到那台 VM 埠的 `ssh -L`／`-R` 或任何 `ssh -D`（host-guard 會擋）。

### 別台主機上的模擬器

```bash
vm add android --host lab --avd lab-a35 --memory-gb 4 --cores 4 --disk-gb 15   # 建立並登記（不借用）
vm borrow android "測試登入" --avd lab-a35                                       # 之後用法和這台的模擬器一樣
vm adb android --avd lab-a35 -- install app.apk                                  # app.apk 在你這台
```

- **前置條件**：那台主機的帳號家目錄裡有可攜式 JDK 17 與 Android SDK（cmdline-tools、emulator、platform-tools、要用的系統映像），不需 sudo；路徑記在 `host.yaml` 的 `android_sdk`、`java_home`（`vm host add` 的 `--android-sdk`、`--java-home`，`~` 指那台的家目錄）。缺了就請使用者處理，Agent 不改 `host.yaml`。
- **建立**：`vm add android --host` 在那台用 `avdmanager` 建立模擬器（放在那台 `vm_root` 的 `avd/`），寫入記憶體（`hw.ramSize`）、核心數與資料分割大小，再登記到 `machines.yaml` 的 `avds`。套用「新增機器」的 android 最低／最高（超過最高只有使用者本人 `--human`）、那台的硬碟上限與剩餘硬碟、`kinds`；名稱在所有主機間不能重複。系統映像預設 `system-images;android-35;google_apis_playstore;x86_64`（`--image`），裝置預設 `pixel_6`（`--device`）。建立者不會成為借用者。
- **只能借登記過的**：別台主機上沒經 `vm add android` 建立的模擬器，`vm list android` 標「未登記」，借用時拒絕。這台的模擬器照舊不用登記。
- **操作**：隔離規則、`vm adb` 的限制與重試都和這台一樣，adb 在那台執行、用它自己的專用服務，那台預設的 adb 服務與 USB 裝置不會被碰。`install`、`push` 的檔案從你這台目前的資料夾找，vm 先複製到那台的暫存資料夾（重試時不重傳），`pull` 先拉到那台再複製回你這台，指令結束後暫存資料夾就刪掉；adb 印出的路徑會是那台的暫存路徑。`install` 一次一個 APK（寫在最後）、`pull` 一次一個裝置路徑；`install-multiple`、`sideload`、`backup`、`restore` 在別台主機不能用。`vm adb ... -- shell` 不帶指令的互動式 shell 經 SSH 沒有終端機，請改成每次帶指令。`--emulator-args` 的 `-cores` 不能超過登記的核心數。
- 開機紀錄在那台的 `<vm_root>/android/<名稱>.log`（`vm status android --avd <名稱>` 會列出）。

## 機器清單

`~/vm/machines.yaml` 記每台機器的資源、連接埠與重建容器的設定（`create`），格式見 [FORMATS.md](FORMATS.md)。

- 使用者可以直接手改；Agent 不改這個檔案（host-guard 會擋），新機器用 `vm add`，要改既有機器就請使用者改。
- 手改後執行任一 vm 指令（例如 `vm status`）：各機的 `create.sh` 與給 host-guard 看的 `machines.index.json` 會依清單重新產生。`create` 設定寫錯時 `vm status` 會印警告，`create.sh` 維持舊版；整份清單讀不懂（例如 YAML 寫錯）時，借用、歸還與看守沿用上次讀到的清單繼續運作，`vm add` 拒絕，各指令都印出要修正的位置。
- `create.sh` 是產生的檔案，不要手改。
- `rules` 段落是每種機器的最低／最高資源（見「新增機器」）。清單沒有這段時，vm 第一次執行會把預設值加在檔案末尾（原有內容一字不動）；改數字後下一個 vm 指令就生效。
- 舊的 `machines.json` 在第一次執行時自動轉成 `machines.yaml`，核對一致後移到垃圾桶；原本手寫的 `create.sh` 能轉的會轉成 `create` 設定並換成產生的版本（舊檔也進垃圾桶）。轉換失敗時舊檔不動，vm 繼續讀 `machines.json`，訊息寫明原因。

## Android 模擬器

主機上的 Android 模擬器（AVD）不進 Docker，但開機一樣只經 `vm`，每台模擬器是一筆借用，名稱寫成 `android --avd <名稱>`（`vm list` 顯示為 `android:<名稱>`，兩種寫法都收）。

```bash
vm list android                                   # 全部模擬器與狀態
vm borrow android "測試登入" --avd pixel [--hours N] [--emulator-args "-cores 2"]
vm adb android --avd pixel -- install app.apk     # 對自己的模擬器下 adb 指令
vm adb android --avd pixel -- shell getprop sys.boot_completed
vm extend android --avd pixel                     # extend、return、start、status 都同樣寫法
vm return android --avd pixel
```

**可以自己做的事**：經 vm 借到的模擬器，自己開機、安裝、試跑腳本、正式測試、重開與歸還，都不用問使用者。只有碰手機、真實帳號或共用設定（adb 金鑰、vm-watch 服務）才問。這取代各專案沿用的 nozeho-adb-hold2／cond5e 條件。使用者要你操作實體手機時，以 `adb devices` 查序號、`adb -s <手機序號> …` 直接用主機預設的 adb 服務。

**每筆借用一個專用 adb 服務**：

- `vm borrow` 先記下借用（含借用編號與服務埠），在 5700 起的埠開這筆借用自己的 adb 服務，環境帶 `ADB_USB=0`、`ADB_MDNS=0`、`ADB_EMU=0` 與 `VM_ADB_LEASE=<借用編號>`：從啟動起就不找 USB 與網路上的手機。模擬器主控台埠從 5600 起（預設服務掃描不到），以同樣的環境開機，只向自己的服務登記。
- 主機預設的 5037 服務保留給使用者的手機：vm 不啟動也不查詢它，模擬器也不登記到它上面。
- 成功時印出模擬器名稱（例如 `emulator-5600`）與 `vm adb` 用法。開機要一兩分鐘，用 `vm adb android --avd <名稱> -- wait-for-device` 等它。開機輸出在 `~/vm/android/<名稱>.log`。
- 先等開機完成再操作：`timeout 300 vm adb android --avd <名稱> -- wait-for-device shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 1; done'`。

**操作一律經 `vm adb`**：`vm adb android --avd <名稱> -- <adb 參數>` 自動帶上自己的服務埠（`-P`）、模擬器名稱（`-s`）與隔離環境，結束碼就是 adb 的結束碼；只有借用者能用。

- 擋下並說明原因：`connect`、`pair`、`disconnect`、`tcpip`、`mdns`、`kill-server`、`start-server`、`-d`、`-e`、另指 `-s`／`-P`、`-H`、`-L`、`-a`。
- 不要直接下 `adb -s emulator-…`，也不要自己 export `ANDROID_ADB_SERVER_PORT`、`ADB_USB`、`ADB_MDNS`、`ADB_EMU`、`VM_ADB_LEASE`：vm 從不把這些放進你的 shell。
- 每次 `vm adb` 前 vm 先核對服務：埠上是帶這筆借用編號的服務就照常送；服務不見了就以同樣的隔離環境重開（模擬器沒重新出現就照開機失敗處理）；埠被別的程式占用時不送指令、不動那個程式，停下並以 HCOM 通知。
- **已知限制：模擬器和它的 adb 服務之間的連線偶爾會被模擬器那一端切斷**，大量傳輸時（例如 pull 幾十 MB 的檔案）比較常見，通常 1 秒內自動接回。你會看到：
  - `pull`：vm 等它接回（最多 5 秒）、重新核對服務與裝置清單後自動重試，最多 2 次，每次在 stderr 印一行「…第 N/2 次重試 pull」；成功後還會比對寫出的檔案大小和裝置上的是否一致，不一致也算失敗（結束碼 1）。所以不要用 pull 抓還在寫入的檔案（log、錄影），改用 `exec-out cat` 或先停止寫入。
  - `push`、`install`：只有能確定指令還沒送出時才自動重試。已經送出才斷線，vm 印「結果不確定」並保留失敗的結束碼：自己確認裝置上的狀態（例如 `shell pm list packages`、`shell ls -l`）再決定要不要重下，因為重複 `install`（沒加 `-r`）可能失敗或重裝。
  - `shell`、`exec-out`、`logcat`、`install-multiple` 等其他指令不會自動重試：輸出很長時一樣可能中斷，重下一次即可。
  - 重試仍失敗時結束碼是最後一次的結果，照訊息處理；不用歸還或重開。pull、push、install 的進度條不會顯示。

**裝置清單核對**：服務啟動後、開機後、歸還前，以及每次 `vm adb` 的 pull、push、install（含重試）之前，vm 核對專用服務裡只有自己的模擬器。多出項目時 1 秒內重讀幾次，消失就當讀漏；仍在才停下這一筆（關掉它的模擬器與服務、借用保留），以 HCOM 通知借用者與主控（主控取借用者 HCOM 標籤的第一段，例如標籤 `luna-qa` 的 `luna`）。讀不到清單時停下這筆的 adb 操作並通知。這些都不擋歸還。

**開機失敗**：模擬器起不來、等不到它出現在自己的服務上、或服務裡多出不明裝置時，vm 收掉這筆自己開的服務與模擬器，借用保留：`vm start` 重試，或 `vm return`。開機中途被中斷（vm 程式在開機完成前結束），下次 `vm start` 或看守會先依借用編號找出自己的服務、依 AVD 名稱找出模擬器收掉；同埠上沒有這筆借用編號的程式一律不動。

**收尾**：歸還、到期、HCOM 消失收回、低記憶體關機時，vm 先以命令列的 AVD 名稱找出模擬器程序，記下 PID＋啟動時間；經模擬器主控台（`~/.emulator_console_auth_token`）在同一次連線裡問到相同的 AVD 名稱才送 `kill`；名稱不符或連不上，就對 PID＋啟動時間仍相符的程序送 SIGTERM，最後 SIGKILL。接著結束這筆借用自己的 adb 服務（不用 `kill-server`，不碰其他服務）。借用已結束卻還帶著 vm 借用編號的 adb 服務（例如歸還後才被 adb 客戶端自行補開的），看守每輪會收掉。全程不經任何 adb 服務，服務已掛掉也收得掉；都失敗就照「關機失敗」流程保留借用、每輪重試並通知你。低記憶體關機後 `vm start` 會開新的專用服務。

**其他規則**：

- 同一台模擬器同時只借給一人；不同模擬器可同時借給不同 Agent。
- 記憶體需求是該模擬器 `config.ini` 的 `hw.ramSize` 加 2G，讀不到時算 4G；檢查方式同虛擬機。
- **固定核心**：每次開機 vm 從同一台主機沒被正在執行的機器占用的核心中，挑編號最小的 `hw.cpu.ncore` 個（`--emulator-args` 有 `-cores N` 時用 N，都沒寫時 2 個），用 `taskset` 綁住模擬器並記在借用紀錄（`vm status` 列出）；不夠就不開機。
- 找模擬器的資料夾依序是 `$ANDROID_AVD_HOME`、`~/.android/avd`、各 SDK 的 `avd/`、`~/Android/` 底下名稱含 `avd` 的資料夾（例如 `~/Android/qa88-avd`）。同名出現在兩個資料夾時拒絕，先改名。SDK 依序找 `$ANDROID_HOME`、`$ANDROID_SDK_ROOT`、`~/Android/Sdk`、`~/Android/sdk`、`~/android-sdk`，用第一個有 `emulator` 且有該模擬器系統映像的。
- 可以自己建模擬器（`avdmanager create avd`），建好就能借。不要直接執行 `emulator -avd …` 或 SDK 的 `qemu-system-*`：host-guard 會擋，看守也會關掉沒借用的模擬器。
- 沒有借用卻在執行的模擬器：看守第一次處理模擬器時就已在執行的（首次巡查保留中）不會因沒借用被關，`vm list` 會標示；它保留中不能借用，原本開它的 Agent 也不能接手，要用請使用者放行或等它結束。其他沒借用的，看守記入 `vm.log`，10 分鐘內沒人借用就關機；`vm borrow` 它時 vm 先關掉再以專用服務重開，裡面正在跑的東西會中斷。
- 舊借用（改版前借的，沒有專用服務）：照上面的收尾方式關機；`vm adb` 不能用，關機後 `vm start` 或 `vm return` 後重借都會改用專用服務。

## 連線

`vm status <機器>` 會列出 ssh 名稱與連線埠。所有連線埠都只綁本機 `127.0.0.1`。

- **ssh**：`ssh -F ~/vm/ssh/config <ssh 名稱>`；設定與金鑰都在 `~/vm/ssh/`。
- **網頁畫面**：Windows 機器的 `web` 埠是 dockur/windows 內建的網頁畫面，瀏覽器開 `http://127.0.0.1:<web 埠>/`；macOS 機器用 `vnc` 埠。
- **遠端桌面**：Windows 機器的 `rdp` 埠，用遠端桌面用戶端連 `127.0.0.1:<rdp 埠>`。
- 用瀏覽器操作虛擬機網頁畫面時，瀏覽器資料放在 `~/vm/browser/`。

## 資料夾

`~/vm`（測試或其他位置用環境變數 `VM_HOME` 或 `--root` 指定）只放資料：機器清單 `machines.yaml`、每台機器的 `~/vm/<機器>/`（磁碟、掛載資料、客體安裝檔如 Windows 的 `oem/`、產生的 `create.sh`）、借用紀錄、看守狀態、紀錄檔 `vm.log`、`ssh/` 與 `browser/`。管理程式都在本技能的 `scripts/`。檔案格式見 [FORMATS.md](FORMATS.md)；改格式時 host-guard 的規則要一起改。

## 看守服務

`scripts/vm-watch.service` 是 systemd 使用者服務範本，執行安裝後的 `~/.agents/skills/vm/scripts/vm.py watch`。複製到 `~/.config/systemd/user/` 後 `systemctl --user enable --now vm-watch.service`；更新技能後 `systemctl --user restart vm-watch.service` 才會生效。主機上只該有這一個看守。

## 已知限制

- host-guard 擋的是 Agent 不小心繞過借用的常見做法（直接 `docker start/stop`、改借用紀錄、自建關機排程、私自建立 KVM 容器、使用使用者專用動作），**不是資安防線**。所有 Agent 與使用者是同一個系統帳號，刻意偽造 `HCOM_INSTANCE_NAME` 或自己寫程式改紀錄仍擋不住。
- Claude 的檔案編輯工具寫入狀態檔會被擋，但 Codex 的檔案編輯工具不經過 host-guard，只擋得住它下的 shell 指令。
- 沒有排隊候補；一般測試容器不歸本技能管。
- `rules` 的 android 規則只在 `vm add android --host` 建立別台主機的模擬器時檢查；這台的模擬器用 `avdmanager` 建立、不經 `vm add`，借用時不檢查最低／最高資源。
- 別台主機上沒借用卻在執行的模擬器，看守不會自動關機（借用時 vm 會先關掉再重開）；那台上借用結束後才被補開的 adb 服務，看守也不會收。
- 模擬器的程式是從程式清單（`ps`）認的：只有 SDK 的 `emulator` 或 `qemu-system-*` 帶著 `-avd <名稱>`（或 `@<名稱>`）才算，Docker 虛擬機裡的 qemu 不算。
- 別台主機斷線時 vm 無法強制關掉那台上到期的機器，只會通知；連回後才收回。到期時 vm 開的轉接照樣關掉。
- 別台主機上的 Windows 登入密碼會存在那台 Docker 容器的設定裡（`docker inspect` 看得到），那台有 Docker 權限的帳號都看得到，和這台一樣。傳過去的密碼暫存檔在建立成功或失敗時立刻刪掉；暫存檔建立後、刪掉前斷線（含已傳完、正在建立容器時），暫存檔會留在那台的 `<vm_root>/.tmp/`，直到連回後 vm 第一次接觸那台（看守每 30 秒一次，通常連回後一分鐘內）才刪掉。刪不掉時（例如資料夾權限被改）vm 不對那台做任何動作，`vm list` 把那台的機器標「主機連不上」並寫明原因，等使用者清掉。
- `~/.ssh/config` 裡那台主機的 `LocalForward`／`DynamicForward` 設定會跟著 vm 開的轉接一起生效；vm 只保證它自己加的轉接只綁 `127.0.0.1`。
- 使用者自己手開的轉接由使用者自己關：歸還後它仍在監聽，機器關機時連不上；同一台機器再借給別人並開機後，那條轉接會再次連通。
