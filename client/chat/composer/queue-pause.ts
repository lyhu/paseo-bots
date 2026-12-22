// 队列暂停态已归并至 session/outbox；保留薄转发以兼容既有测试导入路径。
export { isQueuePaused, setQueuePaused, subscribeQueuePause } from "../session/outbox";
