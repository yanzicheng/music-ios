/* v66（build-27）：构建信息。
   本文件会被 CI 在 cordova prepare 之前覆写成真实构建号 / 提交号 / 打包时间
   （见 .github/workflows/ios-build.yml 的 "Inject build info" 步骤）：
   仓库里的这一份是本地开发默认值，装到真机上的包会显示成 build-27 / 短提交号。
   界面（我的 → 诊断与反馈）与诊断日志头部都会读它，用来确认"手上这个包到底是不是 build-27"。 */
window.BUILD_INFO = {
  build: 'build-27',
  commit: 'local',
  builtAt: 'dev'
}
