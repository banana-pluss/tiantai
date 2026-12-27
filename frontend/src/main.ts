import {createApp} from 'vue'
import {ElAlert,ElButton,ElInput,ElSelect,ElOption,ElSwitch,ElInputNumber,ElDialog,ElPagination,ElPopover,ElCheckbox,ElConfigProvider,ElTag,ElTooltip} from 'element-plus'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import './theme.css'
import './themes.css'
import App from './App.vue'
const app=createApp(App)
for(const part of [ElAlert,ElButton,ElInput,ElSelect,ElOption,ElSwitch,ElInputNumber,ElDialog,ElPagination,ElPopover,ElCheckbox,ElConfigProvider,ElTag,ElTooltip]) app.use(part)
app.mount('#app')
