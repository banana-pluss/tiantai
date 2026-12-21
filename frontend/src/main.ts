import {createApp} from 'vue'
import {ElButton, ElInput, ElSelect, ElOption, ElSwitch, ElInputNumber, ElDialog, ElPagination, ElPopover, ElCheckbox, ElConfigProvider,ElTooltip} from 'element-plus'
import 'element-plus/dist/index.css'
import './theme.css'
import App from './App.vue'
const app=createApp(App)
for(const part of [ElButton,ElInput,ElSelect,ElOption,ElSwitch,ElInputNumber,ElDialog,ElPagination,ElPopover,ElCheckbox,ElConfigProvider,ElTooltip]) app.use(part)
app.mount('#app')
